import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test, vi } from 'vitest';

import { DATABASE_FILENAME, openDatabase } from '$tim/db/database.js';
import { nonSyncedUpsertPlan } from '$tim/db/plan.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { createReview } from '$tim/db/review.js';
import { recordWorkspace } from '$tim/db/workspace.js';
import { acquireWorkspaceLock } from '$tim/db/workspace_lock.js';
import { loadEffectiveConfig, loadGlobalConfigForNotifications } from '$tim/configLoader.js';
import type { PlanDetail } from './db_queries.js';
import {
  getDashboardData,
  getPlanDetailRouteData,
  getPlansPageData,
  loadChatExecutorOptionsForProject,
  loadChatPromptsForProject,
  loadPrFixExecutorOptionsForProject,
  loadDevelopmentWorkflowForProject,
  loadProofConfiguredForProject,
  toPlanDetailView,
  toPlanReviewListItems,
} from './plans_browser.js';

const DASHBOARD_PLAN_KEYS = [
  'canUpdateDocs',
  'depsFullyResolved',
  'displayStatus',
  'epic',
  'hasPr',
  'planId',
  'priority',
  'projectId',
  'reviewIssueCount',
  'status',
  'taskCounts',
  'title',
  'uuid',
] as const;

vi.mock('$tim/configLoader.js', () => ({
  loadEffectiveConfig: vi.fn(async () => ({})),
  loadGlobalConfigForNotifications: vi.fn(async () => ({})),
}));

describe('lib/server/plans_browser', () => {
  let tempDir: string;
  let db: Database;
  let projectId: number;
  let otherProjectId: number;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-web-plans-browser-test-'));
  });

  beforeEach(() => {
    vi.mocked(loadEffectiveConfig).mockClear();
    vi.mocked(loadGlobalConfigForNotifications).mockReset();
    vi.mocked(loadGlobalConfigForNotifications).mockResolvedValue({
      chat: [{ executor: 'claude-code', model: 'global-chat-model' }],
      chatPrompts: [{ name: 'Global', prompt: 'Global prompt.' }],
      prFix: { options: [{ executor: 'codex-cli', model: 'global-fix-model' }] },
    } as any);
    const dbPath = path.join(tempDir, `${crypto.randomUUID()}-${DATABASE_FILENAME}`);
    db = openDatabase(dbPath);

    projectId = getOrCreateProject(db, 'repo-plans-browser-1', {
      origin: 'created',
      remoteUrl: 'https://example.com/repo-plans-browser-1.git',
      lastGitRoot: '/tmp/repo-plans-browser-1',
    }).id;
    otherProjectId = getOrCreateProject(db, 'repo-plans-browser-2', {
      origin: 'created',
      remoteUrl: 'https://example.com/repo-plans-browser-2.git',
      lastGitRoot: '/tmp/repo-plans-browser-2',
    }).id;

    seedProjects(db, projectId, otherProjectId);

    vi.mocked(loadEffectiveConfig).mockImplementation(async (_overridePath, options) => {
      if (options?.cwd === '/tmp/repo-plans-browser-1') {
        return {
          updateDocs: { mode: 'after-completion', applyLessons: true },
          chat: [{ executor: 'codex-cli', model: 'gpt-6-luna:high' }],
        } as any;
      }
      if (options?.cwd === '/tmp/repo-plans-browser-2') {
        return { updateDocs: { mode: 'never', applyLessons: false } } as any;
      }
      return {};
    });
  });

  afterEach(() => {
    db.close(false);
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('deferred reviews stay in the plan browser and leave active work', async (): Promise<void> => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'review-deferred-plan',
      planId: 400,
      title: 'Review this later',
      status: 'review_deferred',
    });
    const browser = await getPlansPageData(db, String(projectId));
    expect(browser.plans.find((plan) => plan.uuid === 'review-deferred-plan')).toMatchObject({
      status: 'review_deferred',
      displayStatus: 'review_deferred',
    });
    const dashboard = await getDashboardData(db, String(projectId));
    expect(dashboard.plans.some((plan) => plan.uuid === 'review-deferred-plan')).toBe(false);
  });

  test('getPlansPageData returns plans for a specific project id', async () => {
    const result = await getPlansPageData(db, String(projectId));

    expect(result.plans.map((plan) => [plan.projectId, plan.uuid])).toEqual([
      [projectId, 'dependency-done'],
      [projectId, 'feature-plan'],
    ]);
    expect(result.plans.find((plan) => plan.uuid === 'feature-plan')).toEqual({
      uuid: 'feature-plan',
      projectId,
      planId: 402,
      title: 'Feature plan',
      goal: 'Show the Plans detail pane',
      status: 'in_progress',
      displayStatus: 'in_progress',
      priority: 'high',
      epic: false,
      updatedAt: expect.any(String),
      hasPullRequests: false,
      prSummaryStatus: 'none',
      depsFullyResolved: true,
      taskCounts: { done: 0, total: 1 },
      reviewIssueCount: 0,
    });
    expect(loadEffectiveConfig).not.toHaveBeenCalled();
  });

  test('getPlansPageData returns plans across projects in all-project mode', async () => {
    const result = await getPlansPageData(db, 'all');

    expect(result.plans.map((plan) => [plan.projectId, plan.uuid])).toEqual([
      [projectId, 'dependency-done'],
      [projectId, 'feature-plan'],
      [otherProjectId, 'other-project-plan'],
    ]);
  });

  test('getDashboardData returns compact plans for statuses rendered by the dashboard', async () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'pending-plan',
      planId: 403,
      title: 'Pending plan',
      status: 'pending',
      priority: 'medium',
      filename: '403-pending.plan.md',
      sourceCreatedAt: daysAgo(2),
      sourceUpdatedAt: daysAgo(2),
    });

    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'open-dependency',
      planId: 404,
      title: 'Open dependency',
      status: 'pending',
      priority: 'medium',
      filename: '404-open-dependency.plan.md',
      sourceCreatedAt: daysAgo(2),
      sourceUpdatedAt: daysAgo(2),
    });

    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'blocked-plan',
      planId: 405,
      title: 'Blocked plan',
      status: 'in_progress',
      priority: 'high',
      filename: '405-blocked.plan.md',
      sourceCreatedAt: daysAgo(2),
      sourceUpdatedAt: daysAgo(2),
      dependencyUuids: ['open-dependency'],
    });

    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'needs-review-plan',
      planId: 406,
      title: 'Needs review plan',
      status: 'needs_review',
      priority: 'high',
      filename: '406-needs-review.plan.md',
      sourceCreatedAt: daysAgo(2),
      sourceUpdatedAt: daysAgo(2),
      pullRequest: ['https://github.com/example/repo/pull/406'],
    });

    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'ready-prereq',
      planId: 407,
      title: 'Ready prerequisite',
      status: 'done',
      priority: 'low',
      filename: '407-ready-prereq.plan.md',
      sourceCreatedAt: daysAgo(20),
      sourceUpdatedAt: daysAgo(20),
    });

    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'ready-plan',
      planId: 408,
      title: 'Ready plan',
      status: 'pending',
      priority: 'urgent',
      filename: '408-ready.plan.md',
      sourceCreatedAt: daysAgo(2),
      sourceUpdatedAt: daysAgo(2),
      dependencyUuids: ['ready-prereq'],
      tasks: [{ title: 'Ready task', description: 'Can be started', done: false }],
    });

    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'recently-done-plan',
      planId: 409,
      title: 'Recently done plan',
      status: 'done',
      priority: 'medium',
      filename: '409-recently-done.plan.md',
      sourceCreatedAt: daysAgo(2),
      sourceUpdatedAt: daysAgo(2),
    });

    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'old-done-plan',
      planId: 410,
      title: 'Old done plan',
      status: 'done',
      priority: 'medium',
      filename: '410-old-done.plan.md',
      sourceCreatedAt: daysAgo(20),
      sourceUpdatedAt: daysAgo(20),
    });

    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'cancelled-plan',
      planId: 411,
      title: 'Cancelled plan',
      status: 'cancelled',
      priority: 'low',
      filename: '411-cancelled.plan.md',
      sourceCreatedAt: daysAgo(2),
      sourceUpdatedAt: daysAgo(2),
    });

    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'deferred-plan',
      planId: 412,
      title: 'Deferred plan',
      status: 'deferred',
      priority: 'low',
      filename: '412-deferred.plan.md',
      sourceCreatedAt: daysAgo(2),
      sourceUpdatedAt: daysAgo(2),
    });

    const result = await getDashboardData(db, String(projectId));

    expect(result.plans.map((plan) => [plan.planId, plan.displayStatus])).toEqual([
      [402, 'in_progress'],
      [406, 'needs_review'],
      [408, 'ready'],
    ]);
    expect(result.plans.find((plan) => plan.uuid === 'ready-plan')).toEqual({
      uuid: 'ready-plan',
      projectId,
      planId: 408,
      title: 'Ready plan',
      status: 'pending',
      displayStatus: 'ready',
      priority: 'urgent',
      epic: false,
      canUpdateDocs: true,
      hasPr: false,
      reviewIssueCount: 0,
      depsFullyResolved: true,
      taskCounts: { done: 0, total: 1 },
    });
    expect(result.plans.find((plan) => plan.uuid === 'needs-review-plan')?.hasPr).toBe(true);
    for (const plan of result.plans) {
      expect(Object.keys(plan).toSorted()).toEqual(DASHBOARD_PLAN_KEYS);
    }
    expect(JSON.stringify(result)).not.toContain('Can be started');
  });

  test('loadProofConfiguredForProject reads proofGeneration from the project git root', async () => {
    vi.mocked(loadEffectiveConfig).mockImplementation(async (_overridePath, options) => {
      if (options?.cwd === '/tmp/repo-plans-browser-1') {
        return {
          proofGeneration: { instructions: 'Capture browser proof artifacts.' },
        } as any;
      }
      return {};
    });

    await expect(loadProofConfiguredForProject(db, projectId)).resolves.toBe(true);
    expect(loadEffectiveConfig).toHaveBeenCalledWith(undefined, {
      cwd: '/tmp/repo-plans-browser-1',
    });
  });

  test('loadProofConfiguredForProject returns false when proofGeneration instructions are absent', async () => {
    vi.mocked(loadEffectiveConfig).mockResolvedValue({ proofGeneration: {} } as any);

    await expect(loadProofConfiguredForProject(db, projectId)).resolves.toBe(false);
  });

  test('loadDevelopmentWorkflowForProject reads the workflow and defaults to pr-based', async () => {
    vi.mocked(loadEffectiveConfig).mockResolvedValueOnce({
      developmentWorkflow: 'trunk-based',
    } as any);
    await expect(loadDevelopmentWorkflowForProject(db, projectId)).resolves.toBe('trunk-based');
    expect(loadEffectiveConfig).toHaveBeenCalledWith(undefined, {
      cwd: '/tmp/repo-plans-browser-1',
    });

    vi.mocked(loadEffectiveConfig).mockResolvedValueOnce({} as any);
    await expect(loadDevelopmentWorkflowForProject(db, projectId)).resolves.toBe('pr-based');
  });

  test('loadChatExecutorOptionsForProject reads choices from the project git root', async () => {
    await expect(loadChatExecutorOptionsForProject(db, projectId)).resolves.toEqual([
      { executor: 'codex-cli', model: 'gpt-6-luna:high' },
    ]);
  });

  test('loadChatPromptsForProject reads chatPrompts from the project git root', async () => {
    vi.mocked(loadEffectiveConfig).mockImplementation(async (_overridePath, options) => {
      if (options?.cwd === '/tmp/repo-plans-browser-1') {
        return { chatPrompts: [{ name: 'Review', prompt: 'Review the latest changes.' }] } as any;
      }
      return {} as any;
    });

    await expect(loadChatPromptsForProject(db, projectId)).resolves.toEqual([
      { name: 'Review', prompt: 'Review the latest changes.' },
    ]);
  });

  test('loadChatPromptsForProject returns an empty list without config or on errors', async () => {
    vi.mocked(loadEffectiveConfig).mockResolvedValue({} as any);
    await expect(loadChatPromptsForProject(db, projectId)).resolves.toEqual([]);

    vi.mocked(loadEffectiveConfig).mockRejectedValue(new Error('bad config'));
    await expect(loadChatPromptsForProject(db, projectId)).resolves.toEqual([]);
  });

  test('loadPrFixExecutorOptionsForProject reads prFix.options from the project git root', async () => {
    vi.mocked(loadEffectiveConfig).mockResolvedValue({
      chat: [{ executor: 'codex-cli', model: 'gpt-6-luna:high' }],
      prFix: { options: [{ executor: 'claude-code', model: 'opus' }] },
    } as any);

    await expect(loadPrFixExecutorOptionsForProject(db, projectId)).resolves.toEqual([
      { executor: 'claude-code', model: 'opus' },
    ]);
  });

  test('chat and PR fix loaders use the global config for the all-projects view', async () => {
    await expect(loadChatExecutorOptionsForProject(db, 'all')).resolves.toEqual([
      { executor: 'claude-code', model: 'global-chat-model' },
    ]);
    await expect(loadChatPromptsForProject(db, 'all')).resolves.toEqual([
      { name: 'Global', prompt: 'Global prompt.' },
    ]);
    await expect(loadPrFixExecutorOptionsForProject(db, 'all')).resolves.toEqual([
      { executor: 'codex-cli', model: 'global-fix-model' },
    ]);
    expect(loadEffectiveConfig).not.toHaveBeenCalled();
  });

  test('chat loaders use the global config for a project without a git root', async () => {
    const noRootProjectId = getOrCreateProject(db, 'repo-plans-browser-no-root', {
      origin: 'created',
    }).id;

    await expect(loadChatExecutorOptionsForProject(db, noRootProjectId)).resolves.toEqual([
      { executor: 'claude-code', model: 'global-chat-model' },
    ]);
    expect(loadEffectiveConfig).not.toHaveBeenCalled();
  });

  test('chat loaders fall back to defaults when the global config has no choices', async () => {
    vi.mocked(loadGlobalConfigForNotifications).mockResolvedValue({} as any);

    await expect(loadChatExecutorOptionsForProject(db, 'all')).resolves.toEqual([
      { executor: 'claude-code' },
      { executor: 'codex-cli' },
    ]);
    await expect(loadChatPromptsForProject(db, 'all')).resolves.toEqual([]);
  });

  test('loadPrFixExecutorOptionsForProject falls back to default choices', async () => {
    vi.mocked(loadEffectiveConfig).mockResolvedValue({
      prFix: { executor: 'codex-cli' },
    } as any);

    await expect(loadPrFixExecutorOptionsForProject(db, projectId)).resolves.toEqual([
      { executor: 'claude-code' },
      { executor: 'codex-cli' },
    ]);
  });

  test('getDashboardData includes reviewed plans and omits pending dependents', async () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'reviewed-plan',
      planId: 413,
      title: 'Reviewed plan',
      status: 'reviewed',
      priority: 'high',
      filename: '413-reviewed.plan.md',
      sourceCreatedAt: daysAgo(2),
      sourceUpdatedAt: daysAgo(2),
    });

    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'depends-on-reviewed',
      planId: 414,
      title: 'Plan depending on reviewed',
      status: 'pending',
      priority: 'medium',
      filename: '414-depends-on-reviewed.plan.md',
      sourceCreatedAt: daysAgo(2),
      sourceUpdatedAt: daysAgo(2),
      dependencyUuids: ['reviewed-plan'],
    });

    const result = await getDashboardData(db, String(projectId));

    const reviewedEntry = result.plans.find((p) => p.uuid === 'reviewed-plan');
    const dependentEntry = result.plans.find((p) => p.uuid === 'depends-on-reviewed');

    // The reviewed plan appears in the dashboard (not terminal)
    expect(reviewedEntry).toBeDefined();
    expect(reviewedEntry?.displayStatus).toBe('reviewed');

    // Pending plans are not rendered by the dashboard.
    expect(dependentEntry).toBeUndefined();
  });

  test('getDashboardData includes every display status consumed by the dashboard', async () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'ready-dashboard-plan',
      planId: 415,
      title: 'Ready dashboard plan',
      status: 'pending',
      priority: 'medium',
      filename: '415-ready-dashboard.plan.md',
      tasks: [{ title: 'Ready task', description: 'Ready details', done: false }],
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'needs-review-dashboard-plan',
      planId: 416,
      title: 'Needs review dashboard plan',
      status: 'needs_review',
      priority: 'medium',
      filename: '416-needs-review-dashboard.plan.md',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'reviewed-dashboard-plan',
      planId: 417,
      title: 'Reviewed dashboard plan',
      status: 'reviewed',
      priority: 'medium',
      filename: '417-reviewed-dashboard.plan.md',
    });

    const result = await getDashboardData(db, String(projectId));

    expect(new Set(result.plans.map((plan) => plan.displayStatus))).toEqual(
      new Set(['ready', 'in_progress', 'needs_review', 'reviewed'])
    );
  });

  test('getDashboardData supports all-project mode', async () => {
    nonSyncedUpsertPlan(db, otherProjectId, {
      uuid: 'other-project-done-recent',
      planId: 502,
      title: 'Other project recently done',
      status: 'done',
      priority: 'medium',
      filename: '502-other-project-recent.plan.md',
      sourceCreatedAt: daysAgo(2),
      sourceUpdatedAt: daysAgo(2),
    });

    nonSyncedUpsertPlan(db, otherProjectId, {
      uuid: 'other-project-deferred',
      planId: 503,
      title: 'Other project deferred',
      status: 'deferred',
      priority: 'low',
      filename: '503-other-project-deferred.plan.md',
      sourceCreatedAt: daysAgo(2),
      sourceUpdatedAt: daysAgo(2),
    });

    const result = await getDashboardData(db, 'all');

    expect(result.plans.map((plan) => [plan.projectId, plan.uuid, plan.displayStatus])).toEqual([
      [projectId, 'feature-plan', 'in_progress'],
    ]);
  });

  describe('getPlanDetailRouteData', () => {
    test('returns plan detail when accessed under the owning project', async () => {
      const result = await getPlanDetailRouteData(db, 'feature-plan', String(projectId));

      expect(result).not.toBeNull();
      expect(result!.redirectTo).toBeUndefined();
      expect(result!.planDetail).toMatchObject({
        uuid: 'feature-plan',
        displayStatus: 'in_progress',
        activeWorkspaces: [
          expect.objectContaining({
            workspacePath: '/tmp/workspaces/feature-plan',
            lockType: 'persistent',
          }),
        ],
        dependencies: [
          expect.objectContaining({
            uuid: 'dependency-done',
            status: 'done',
            isResolved: true,
          }),
        ],
      });
    });

    test('returns plan detail without redirect under "all" project route', async () => {
      const result = await getPlanDetailRouteData(db, 'feature-plan', 'all');

      expect(result).not.toBeNull();
      expect(result!.redirectTo).toBeUndefined();
      expect(result!.planDetail.uuid).toBe('feature-plan');
    });

    test('returns redirect URL when accessed under a different project', async () => {
      const result = await getPlanDetailRouteData(db, 'other-project-plan', String(projectId));

      expect(result).not.toBeNull();
      expect(result!.redirectTo).toBe(`/projects/${otherProjectId}/plans/other-project-plan`);
      expect(result!.planDetail.projectId).toBe(otherProjectId);
    });

    test('returns redirect URL with active tab when tab is active', async () => {
      const result = await getPlanDetailRouteData(
        db,
        'other-project-plan',
        String(projectId),
        'active'
      );

      expect(result).not.toBeNull();
      expect(result!.redirectTo).toBe(`/projects/${otherProjectId}/active/other-project-plan`);
    });

    test('returns null for an unknown plan', async () => {
      await expect(
        getPlanDetailRouteData(db, 'missing-plan', String(projectId))
      ).resolves.toBeNull();
    });

    test('includes reviews belonging to the plan', async () => {
      createReview(db, {
        projectId,
        planUuid: 'feature-plan',
        status: 'complete',
      });

      const result = await getPlanDetailRouteData(db, 'feature-plan', String(projectId));

      expect(result).not.toBeNull();
      expect(result!.reviews).toHaveLength(1);
      expect(result!.reviews[0]).toMatchObject({
        plan_uuid: 'feature-plan',
        status: 'complete',
        pr_url: null,
      });
    });

    test('reviews is empty when the plan has no reviews', async () => {
      const result = await getPlanDetailRouteData(db, 'feature-plan', String(projectId));

      expect(result).not.toBeNull();
      expect(result!.reviews).toEqual([]);
    });

    test('compacts heavyweight nested records for the browser', async () => {
      createReview(db, {
        projectId,
        planUuid: 'feature-plan',
        status: 'complete',
        reviewGuide: '# A potentially very large review guide',
      });
      const result = await getPlanDetailRouteData(db, 'feature-plan', String(projectId));
      expect(result).not.toBeNull();

      const planWithNestedData: PlanDetail = {
        ...result!.planDetail,
        prStatuses: [
          {
            status: {
              pr_url: 'https://github.com/example/repo/pull/42',
              state: 'open',
              merged_at: null,
              title: 'Large PR record',
            },
            checks: [{ name: 'large nested check record' }],
          } as PlanDetail['prStatuses'][number],
        ],
        artifacts: [
          {
            uuid: 'artifact-uuid',
            planUuid: 'feature-plan',
            projectUuid: 'project-uuid',
            filename: 'proof.png',
            mimeType: 'image/png',
            size: 123,
            sha256: 'secret-server-only-hash',
            message: 'tim-proof:image',
            storagePath: '/server-only/path/proof.png',
            deletedAt: null,
            createdAt: '2026-01-01T00:00:00.000Z',
            updatedAt: '2026-01-01T00:00:00.000Z',
            revision: 1,
            fileExists: true,
          },
        ],
      };

      expect(toPlanDetailView(planWithNestedData).prStatuses).toEqual([
        {
          status: {
            pr_url: 'https://github.com/example/repo/pull/42',
            state: 'open',
            merged_at: null,
          },
        },
      ]);
      expect(toPlanDetailView(planWithNestedData).artifacts).toEqual([
        {
          uuid: 'artifact-uuid',
          filename: 'proof.png',
          mimeType: 'image/png',
          size: 123,
          message: 'tim-proof:image',
          deletedAt: null,
          createdAt: '2026-01-01T00:00:00.000Z',
          fileExists: true,
        },
      ]);

      const reviewItems = toPlanReviewListItems(result!.reviews);
      expect(reviewItems).toHaveLength(1);
      expect(reviewItems[0]).not.toHaveProperty('review_guide');
      expect(reviewItems[0]).not.toHaveProperty('error_message');
    });

    test('uses per-project effective config to compute canUpdateDocs', async () => {
      const result = await getPlanDetailRouteData(db, 'feature-plan', String(projectId), 'plans');
      expect(result).not.toBeNull();
      expect(result!.planDetail.canUpdateDocs).toBe(true);
      const otherResult = await getPlanDetailRouteData(
        db,
        'other-project-plan',
        String(otherProjectId),
        'plans'
      );
      expect(otherResult).not.toBeNull();
      expect(otherResult!.planDetail.canUpdateDocs).toBe(false);
    });
  });
});

function seedProjects(db: Database, projectId: number, otherProjectId: number): void {
  const timestamp = daysAgo(3);

  nonSyncedUpsertPlan(db, projectId, {
    uuid: 'dependency-done',
    planId: 401,
    title: 'Dependency done',
    status: 'done',
    priority: 'medium',
    filename: '401-dependency.plan.md',
    sourceCreatedAt: timestamp,
    sourceUpdatedAt: timestamp,
  });

  nonSyncedUpsertPlan(db, projectId, {
    uuid: 'feature-plan',
    planId: 402,
    title: 'Feature plan',
    goal: 'Show the Plans detail pane',
    status: 'in_progress',
    priority: 'high',
    filename: '402-feature.plan.md',
    sourceCreatedAt: timestamp,
    sourceUpdatedAt: timestamp,
    dependencyUuids: ['dependency-done'],
    tasks: [
      { title: 'Wire detail request', description: 'Fetch the selected plan detail', done: false },
    ],
  });

  nonSyncedUpsertPlan(db, otherProjectId, {
    uuid: 'other-project-plan',
    planId: 501,
    title: 'Other project plan',
    status: 'pending',
    priority: 'low',
    filename: '501-other.plan.md',
    sourceCreatedAt: timestamp,
    sourceUpdatedAt: timestamp,
    dependencyUuids: ['feature-plan'],
  });

  const workspace = recordWorkspace(db, {
    projectId,
    taskId: 'task-feature-plan',
    workspacePath: '/tmp/workspaces/feature-plan',
    branch: 'feature/plans-browser',
    planId: '402',
    planTitle: 'Feature plan',
  });

  acquireWorkspaceLock(db, workspace.id, {
    lockType: 'persistent',
    hostname: 'test-host',
    command: 'tim workspace lock',
  });
}

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}
