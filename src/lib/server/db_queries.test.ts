import type { Database } from 'bun:sqlite';
import * as fs from 'node:fs/promises';
import * as os from 'node:os';
import * as path from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'vitest';

import { upsertBranchMergeRequirements } from '$tim/db/branch_merge_requirements.js';
import { DATABASE_FILENAME, openDatabase } from '$tim/db/database.js';
import { nonSyncedUpsertPlan } from '$tim/db/plan.js';
import { insertArtifact } from '$tim/db/artifact.js';
import { insertProofRun } from '$tim/db/proof_run.js';
import { linkPlanToPr, upsertPrStatus } from '$tim/db/pr_status.js';
import { getOrCreateProject } from '$tim/db/project.js';
import { setProjectSetting } from '$tim/db/project_settings.js';
import { getWorkspaceByPath, patchWorkspace, recordWorkspace } from '$tim/db/workspace.js';
import { acquireWorkspaceLock, getWorkspaceLock } from '$tim/db/workspace_lock.js';

import {
  computeCanUpdateDocs,
  getChildPlansForEpic,
  getPlanDetail,
  getPlanListItemsForProject,
  getPlansForProject,
  getPrimaryWorkspacePath,
  getProjectsWithMetadata,
  getWorkspaceDetail,
  getWorkspacesForProject,
} from './db_queries.js';

type FinishExecutorPlan = Parameters<typeof computeCanUpdateDocs>[0];

function makeFinishExecutorPlan(overrides: Partial<FinishExecutorPlan> = {}): FinishExecutorPlan {
  return {
    docsUpdatedAt: null,
    lessonsAppliedAt: null,
    epic: false,
    tasks: [],
    ...overrides,
  };
}

describe('lib/server/db_queries', () => {
  let tempDir: string;
  let db: Database;
  let projectId: number;
  let otherProjectId: number;

  beforeAll(async () => {
    tempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-web-db-queries-test-'));
  });

  beforeEach(() => {
    const dbPath = path.join(tempDir, `${crypto.randomUUID()}-${DATABASE_FILENAME}`);
    db = openDatabase(dbPath);

    projectId = getOrCreateProject(db, 'repo-web-1', {
      origin: 'created',
      projectAgent: null,
      remoteUrl: 'https://example.com/repo-web-1.git',
      lastGitRoot: '/tmp/repo-web-1',
    }).id;
    otherProjectId = getOrCreateProject(db, 'repo-web-2', {
      origin: 'created',
      projectAgent: null,
      remoteUrl: 'https://example.com/repo-web-2.git',
      lastGitRoot: '/tmp/repo-web-2',
    }).id;

    seedPrimaryProject(db, projectId);
    seedSecondaryProject(db, otherProjectId);
  });

  afterEach(() => {
    db.close(false);
  });

  afterAll(async () => {
    await fs.rm(tempDir, { recursive: true, force: true });
  });

  test('needs_attention remains visible, counts as active, and blocks dependents', () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'attention-plan',
      planId: 9001,
      title: 'Examine failure',
      status: 'needs_attention',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'attention-dependent',
      planId: 9002,
      title: 'Wait for fix',
      status: 'pending',
      dependencyUuids: ['attention-plan'],
    });
    const plans = getPlansForProject(db, projectId);
    expect(plans.find((plan) => plan.uuid === 'attention-plan')?.displayStatus).toBe(
      'needs_attention'
    );
    expect(plans.find((plan) => plan.uuid === 'attention-dependent')?.displayStatus).toBe(
      'blocked'
    );
    expect(getProjectsWithMetadata(db).find((project) => project.id === projectId)).toMatchObject({
      activePlanCount: 13,
      statusCounts: { needs_attention: 1 },
    });
  });

  test('planned taskless plans are ready in detail and list queries', async () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'planned-taskless-web',
      planId: 9501,
      title: 'Planned taskless plan',
      planGeneratedAt: '2026-12-21T10:00:00.000Z',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'unplanned-taskless-web',
      planId: 9502,
      title: 'Stub plan',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'legacy-tasked-web',
      planId: 9503,
      title: 'Legacy plan',
      tasks: [{ title: 'Existing task', description: 'Keep legacy readiness' }],
    });

    const enriched = getPlansForProject(db, projectId);
    const list = getPlanListItemsForProject(db, projectId);
    const planned = enriched.find((plan) => plan.uuid === 'planned-taskless-web');
    const stub = enriched.find((plan) => plan.uuid === 'unplanned-taskless-web');
    const legacy = enriched.find((plan) => plan.uuid === 'legacy-tasked-web');

    expect(planned).toMatchObject({
      displayStatus: 'ready',
      planGeneratedAt: '2026-12-21T10:00:00.000Z',
      planned: true,
      runnable: true,
    });
    expect(stub).toMatchObject({ displayStatus: 'pending', planned: false, runnable: false });
    expect(legacy).toMatchObject({ displayStatus: 'ready', planned: true, runnable: true });
    expect(list.find((plan) => plan.uuid === 'planned-taskless-web')?.displayStatus).toBe('ready');
    expect(list.find((plan) => plan.uuid === 'unplanned-taskless-web')?.displayStatus).toBe(
      'pending'
    );
    expect(list.find((plan) => plan.uuid === 'legacy-tasked-web')?.displayStatus).toBe('ready');
    expect((await getPlanDetail(db, 'planned-taskless-web'))?.runnable).toBe(true);
  });

  test('getProjectsWithMetadata reports an enabled project agent', () => {
    const agentEnabled = () =>
      getProjectsWithMetadata(db).find((project) => project.id === projectId)?.agentEnabled;
    expect(agentEnabled()).toBe(false);

    setProjectSetting(db, projectId, 'projectAgent', { enabled: true });
    expect(agentEnabled()).toBe(true);
  });

  test('getProjectsWithMetadata returns correct plan counts by raw status', () => {
    const projects = getProjectsWithMetadata(db);
    const primaryProject = projects.find((project) => project.id === projectId);
    const secondaryProject = projects.find((project) => project.id === otherProjectId);

    expect(projects).toHaveLength(2);
    expect(primaryProject).toMatchObject({
      planCount: 14,
      activePlanCount: 11,
      statusCounts: {
        pending: 2,
        in_progress: 8,
        needs_review: 1,
        done: 3,
        cancelled: 0,
        deferred: 0,
      },
    });
    expect(secondaryProject).toMatchObject({
      planCount: 3,
      activePlanCount: 1,
      statusCounts: {
        pending: 1,
        in_progress: 0,
        needs_review: 0,
        review_deferred: 0,
        done: 1,
        cancelled: 1,
        deferred: 0,
      },
    });
  });

  test('getChildPlansForEpic returns child task and dependency summaries', () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'web-epic',
      planId: 900,
      title: 'Web epic',
      epic: true,
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'web-child-a',
      planId: 901,
      title: 'Web child A',
      parentUuid: 'web-epic',
      tasks: [
        { title: 'done', description: 'done', done: true },
        { title: 'open', description: 'open', done: false },
      ],
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'web-child-b',
      planId: 902,
      title: 'Web child B',
      parentUuid: 'web-epic',
      basePlanUuid: 'web-child-a',
      dependencyUuids: ['web-child-a'],
      tasks: [{ title: 'task', description: 'desc', done: false }],
    });

    const children = getChildPlansForEpic(db, 'web-epic');

    expect(children).toEqual([
      {
        uuid: 'web-child-a',
        planId: 901,
        title: 'Web child A',
        status: 'pending',
        displayStatus: 'ready',
        taskCount: 2,
        doneTaskCount: 1,
        planned: true,
        simple: false,
        dependencies: [],
        basePlanUuid: undefined,
        parentUuid: 'web-epic',
      },
      {
        uuid: 'web-child-b',
        planId: 902,
        title: 'Web child B',
        status: 'pending',
        displayStatus: 'blocked',
        taskCount: 1,
        doneTaskCount: 0,
        planned: true,
        simple: false,
        dependencies: ['web-child-a'],
        basePlanUuid: 'web-child-a',
        parentUuid: 'web-epic',
      },
    ]);
  });

  test('getPlanDetail uses the parent plan issues when the plan has none', async () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'issue-detail-parent',
      planId: 920,
      title: 'Issue parent',
      epic: true,
      issue: ['https://linear.app/team/issue/PAR-2'],
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'issue-detail-child',
      planId: 921,
      title: 'Child without issue',
      parentUuid: 'issue-detail-parent',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'issue-detail-child-own',
      planId: 922,
      title: 'Child with issue',
      parentUuid: 'issue-detail-parent',
      issue: ['https://github.com/owner/repo/issues/5'],
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'issue-detail-orphan',
      planId: 923,
      title: 'No parent, no issue',
    });

    expect((await getPlanDetail(db, 'issue-detail-parent'))?.linkedIssueUrls).toEqual([
      'https://linear.app/team/issue/PAR-2',
    ]);
    expect((await getPlanDetail(db, 'issue-detail-child'))?.linkedIssueUrls).toEqual([
      'https://linear.app/team/issue/PAR-2',
    ]);
    expect((await getPlanDetail(db, 'issue-detail-child-own'))?.linkedIssueUrls).toEqual([
      'https://github.com/owner/repo/issues/5',
    ]);
    expect((await getPlanDetail(db, 'issue-detail-orphan'))?.linkedIssueUrls).toEqual([]);
  });

  test('getPlanDetail includes children for epic plans', async () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'detail-epic',
      planId: 910,
      title: 'Detail epic',
      epic: true,
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'detail-child',
      planId: 911,
      title: 'Detail child',
      parentUuid: 'detail-epic',
      tasks: [{ title: 'task', description: 'desc', done: false }],
    });

    const detail = await getPlanDetail(db, 'detail-epic');

    expect(detail?.children).toEqual([
      {
        uuid: 'detail-child',
        planId: 911,
        title: 'Detail child',
        status: 'pending',
        displayStatus: 'ready',
        taskCount: 1,
        doneTaskCount: 0,
        planned: true,
        simple: false,
        dependencies: [],
        basePlanUuid: undefined,
        parentUuid: 'detail-epic',
      },
    ]);
  });

  test('getPlanDetail returns the sibling group in dependency order', async () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'order-epic',
      planId: 950,
      title: 'Order epic',
      epic: true,
    });
    // 951 depends on 953 and stacks on 954; 954 depends on 952. 955 has no relationships.
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'order-a',
      planId: 951,
      parentUuid: 'order-epic',
      dependencyUuids: ['order-c'],
      basePlanUuid: 'order-d',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'order-b',
      planId: 952,
      parentUuid: 'order-epic',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'order-c',
      planId: 953,
      parentUuid: 'order-epic',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'order-d',
      planId: 954,
      parentUuid: 'order-epic',
      dependencyUuids: ['order-b'],
    });
    // A dependency on a plan outside the group does not affect the order.
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'order-outside',
      planId: 956,
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'order-e',
      planId: 955,
      parentUuid: 'order-epic',
      dependencyUuids: ['order-outside'],
    });

    const detail = await getPlanDetail(db, 'order-d');
    expect(detail?.siblingGroup.map((plan) => plan.planId)).toEqual([952, 953, 954, 951, 955]);
    expect(detail?.siblings.map((plan) => plan.uuid)).not.toContain('order-d');

    const noSiblings = await getPlanDetail(db, 'order-outside');
    expect(noSiblings?.siblingGroup).toEqual([]);
  });

  test('getPlanDetail summarizes linked PR readiness for siblings and child dependencies', async () => {
    const prUrl = (n: number): string => `https://github.com/example/repo/pull/${n}`;
    const addPr = (
      n: number,
      options: { state?: string; draft?: boolean; mergedAt?: string | null } = {}
    ): number =>
      upsertPrStatus(db, {
        prUrl: prUrl(n),
        owner: 'example',
        repo: 'repo',
        prNumber: n,
        title: `PR ${n}`,
        state: options.state ?? 'open',
        draft: options.draft ?? false,
        mergedAt: options.mergedAt ?? null,
        lastFetchedAt: recentTimestamp(),
      }).status.id;

    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'readiness-epic',
      planId: 930,
      title: 'Readiness epic',
      epic: true,
      dependencyUuids: ['readiness-draft', 'readiness-none'],
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'readiness-current',
      planId: 931,
      parentUuid: 'readiness-epic',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'readiness-ready',
      planId: 932,
      parentUuid: 'readiness-epic',
      pullRequest: [prUrl(932)],
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'readiness-draft',
      planId: 933,
      parentUuid: 'readiness-epic',
      pullRequest: [prUrl(933)],
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'readiness-merged',
      planId: 934,
      parentUuid: 'readiness-epic',
      pullRequest: [prUrl(934)],
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'readiness-none',
      planId: 935,
      parentUuid: 'readiness-epic',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'readiness-closed',
      planId: 936,
      parentUuid: 'readiness-epic',
      pullRequest: [prUrl(936)],
    });

    addPr(932);
    // One ready explicit PR plus one auto-linked draft PR.
    addPr(933);
    linkPlanToPr(db, 'readiness-draft', addPr(9330, { draft: true }), 'auto');
    addPr(934, { state: 'merged', mergedAt: '2026-03-18T10:00:00.000Z' });
    addPr(936, { state: 'closed' });

    const detail = await getPlanDetail(db, 'readiness-current');
    const readinessByUuid = Object.fromEntries(
      (detail?.siblings ?? []).map((sibling) => [sibling.uuid, sibling.prReadiness])
    );
    expect(readinessByUuid).toEqual({
      'readiness-ready': 'ready',
      'readiness-draft': 'draft',
      'readiness-merged': 'merged',
      'readiness-none': 'none',
      'readiness-closed': 'none',
    });

    const epicDetail = await getPlanDetail(db, 'readiness-epic');
    expect(
      Object.fromEntries(
        (epicDetail?.dependencies ?? []).map((dependency) => [
          dependency.uuid,
          dependency.prReadiness,
        ])
      )
    ).toEqual({
      'readiness-draft': 'draft',
      'readiness-none': 'none',
    });
  });

  test('getPlanDetail includes child external dependency statuses for epic plans', async () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'child-external-status-epic',
      planId: 920,
      title: 'Child external status epic',
      epic: true,
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'child-external-status-finished',
      planId: 921,
      title: 'Finished external dependency',
      status: 'done',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'child-external-status-unfinished',
      planId: 925,
      title: 'Unfinished external dependency',
      status: 'in_progress',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'child-external-status-internal',
      planId: 922,
      title: 'Internal dependency child',
      parentUuid: 'child-external-status-epic',
      tasks: [{ title: 'task', description: 'desc', done: false }],
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'child-external-status-child',
      planId: 923,
      title: 'Child with external dependency',
      parentUuid: 'child-external-status-epic',
      dependencyUuids: ['child-external-status-finished', 'child-external-status-unfinished'],
      tasks: [{ title: 'task', description: 'desc', done: false }],
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'child-external-status-dependent-child',
      planId: 924,
      title: 'Child with internal dependency',
      parentUuid: 'child-external-status-epic',
      dependencyUuids: ['child-external-status-internal'],
      tasks: [{ title: 'task', description: 'desc', done: false }],
    });

    const detail = await getPlanDetail(db, 'child-external-status-epic');

    expect(detail?.childExternalDependencyStatuses).toEqual({
      'child-external-status-finished': {
        status: 'done',
        planId: 921,
        title: 'Finished external dependency',
      },
      'child-external-status-unfinished': {
        status: 'in_progress',
        planId: 925,
        title: 'Unfinished external dependency',
      },
    });
    expect(detail?.childExternalDependencyStatuses).not.toHaveProperty(
      'child-external-status-internal'
    );
  });

  test('getProjectsWithMetadata includes projects with zero plans', () => {
    const emptyProjectId = getOrCreateProject(db, 'repo-web-empty', {
      origin: 'created',
      remoteUrl: 'https://example.com/repo-web-empty.git',
      lastGitRoot: '/tmp/repo-web-empty',
    }).id;

    const projects = getProjectsWithMetadata(db);

    expect(projects.map((project) => project.id)).toEqual([
      projectId,
      otherProjectId,
      emptyProjectId,
    ]);
    const emptyProject = projects.find((project) => project.id === emptyProjectId);
    expect(emptyProject).toBeDefined();
    expect(emptyProject!.planCount).toBe(0);
    expect(emptyProject!.activePlanCount).toBe(0);
  });

  test('getProjectsWithMetadata returns project metadata and the display name, sorted by it', () => {
    const named = getOrCreateProject(db, 'github.com__acme__zeta', { origin: 'created' });
    db.prepare(
      "UPDATE project SET name = 'aardvark notes', description = 'd', archived_at = '2026-01-01' WHERE id = ?"
    ).run(named.id);
    const discovered = getOrCreateProject(db, 'github.com__acme__Beta', { origin: 'discovered' });

    const projects = getProjectsWithMetadata(db);
    expect(projects.find((project) => project.id === named.id)).toMatchObject({
      name: 'aardvark notes',
      description: 'd',
      kind: 'repository',
      origin: 'created',
      archivedAt: '2026-01-01',
      displayName: 'aardvark notes',
    });
    expect(projects.find((project) => project.id === discovered.id)).toMatchObject({
      name: null,
      origin: 'discovered',
      archivedAt: null,
      displayName: 'acme/Beta',
    });
    const names = projects.map((project) => project.displayName);
    expect(names).toEqual(
      [...names].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
    );
    expect(names[0]).toBe('aardvark notes');
  });

  test('getProjectsWithMetadata defaults featured to true when no setting exists', () => {
    const projects = getProjectsWithMetadata(db);
    for (const project of projects) {
      expect(project.featured).toBe(true);
      expect(project.sidebarVisibility).toBe('auto');
    }
  });

  test('getProjectsWithMetadata respects featured setting from project_setting table', () => {
    setProjectSetting(db, projectId, 'featured', false);

    const projects = getProjectsWithMetadata(db);
    const primary = projects.find((p) => p.id === projectId);
    const secondary = projects.find((p) => p.id === otherProjectId);

    expect(primary?.featured).toBe(false);
    expect(secondary?.featured).toBe(true);
  });

  test('getProjectsWithMetadata reads sidebarVisibility and treats other values as auto', () => {
    setProjectSetting(db, projectId, 'sidebarVisibility', 'hide');
    setProjectSetting(db, otherProjectId, 'sidebarVisibility', 'bogus');

    const projects = getProjectsWithMetadata(db);
    expect(projects.find((p) => p.id === projectId)?.sidebarVisibility).toBe('hide');
    expect(projects.find((p) => p.id === otherProjectId)?.sidebarVisibility).toBe('auto');

    setProjectSetting(db, otherProjectId, 'sidebarVisibility', 'show');
    expect(
      getProjectsWithMetadata(db).find((p) => p.id === otherProjectId)?.sidebarVisibility
    ).toBe('show');
  });

  test('getProjectsWithMetadata includes abbreviation and color settings when present', () => {
    setProjectSetting(db, projectId, 'abbreviation', 'RW');
    setProjectSetting(db, projectId, 'color', '#3498db');

    const projects = getProjectsWithMetadata(db);
    const primary = projects.find((p) => p.id === projectId);
    const secondary = projects.find((p) => p.id === otherProjectId);

    expect(primary?.abbreviation).toBe('RW');
    expect(primary?.color).toBe('#3498db');
    expect(secondary?.abbreviation).toBeUndefined();
    expect(secondary?.color).toBeUndefined();
  });

  test('getPlansForProject computes blocked display status for unresolved dependencies', () => {
    const plans = getPlansForProject(db, projectId);
    const blockedPlan = plans.find((plan) => plan.uuid === 'plan-blocked');

    expect(blockedPlan).toBeDefined();
    expect(blockedPlan?.status).toBe('in_progress');
    expect(blockedPlan?.displayStatus).toBe('blocked');
    expect(blockedPlan?.dependencyUuids).toEqual(['plan-dependency-open']);
    expect(blockedPlan?.taskCounts).toEqual({ done: 1, total: 2 });
  });

  test('getPlansForProject computes recently_done display status for recently updated done plans', () => {
    const plans = getPlansForProject(db, projectId);
    const recentPlan = plans.find((plan) => plan.uuid === 'plan-recently-done');

    expect(recentPlan).toBeDefined();
    expect(recentPlan?.status).toBe('done');
    expect(recentPlan?.displayStatus).toBe('recently_done');
  });

  test('plans without dependencies keep their raw status as displayStatus', () => {
    const plans = getPlansForProject(db, projectId);
    const pendingPlan = plans.find((plan) => plan.uuid === 'plan-pending');
    const needsReviewPlan = plans.find((plan) => plan.uuid === 'plan-review');

    expect(pendingPlan).toBeDefined();
    expect(pendingPlan?.displayStatus).toBe('pending');
    expect(needsReviewPlan).toBeDefined();
    expect(needsReviewPlan?.displayStatus).toBe('needs_review');
  });

  test('excludes rejected review issues from plan issue counts', () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-review-count',
      planId: 113,
      title: 'Review count plan',
      status: 'needs_review',
      priority: 'high',
      reviewIssues: [
        {
          severity: 'major',
          category: 'bug',
          content: 'Open issue',
        },
        {
          severity: 'minor',
          category: 'style',
          content: 'Rejected issue',
          rejected: true,
          rejectedReason: 'Not applicable',
        },
      ],
    });

    const plan = getPlansForProject(db, projectId).find(
      (entry) => entry.uuid === 'plan-review-count'
    );

    expect(plan?.reviewIssueCount).toBe(1);
  });

  test('getPlansForProject and getPlanDetail include finish-tracking timestamps', async () => {
    const docsUpdatedAt = '2026-02-03T04:05:06.000Z';
    const lessonsAppliedAt = '2026-02-04T05:06:07.000Z';
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-finish-tracking',
      planId: 115,
      title: 'Plan with finish tracking',
      note: 'Internal note for finish-tracking',
      status: 'done',
      priority: 'medium',
      filename: '115-finish-tracking.plan.md',
      sourceCreatedAt: daysAgo(10),
      sourceUpdatedAt: daysAgo(1),
      sourceDocsUpdatedAt: docsUpdatedAt,
      sourceLessonsAppliedAt: lessonsAppliedAt,
    });

    const plan = getPlansForProject(db, projectId).find(
      (entry) => entry.uuid === 'plan-finish-tracking'
    );
    expect(plan).toMatchObject({
      docsUpdatedAt,
      lessonsAppliedAt,
      note: 'Internal note for finish-tracking',
    });

    const detail = await getPlanDetail(db, 'plan-finish-tracking');
    expect(detail).toMatchObject({
      docsUpdatedAt,
      lessonsAppliedAt,
      note: 'Internal note for finish-tracking',
    });
  });

  test('getPlansForProject treats needs_review dependencies as resolved', () => {
    const plans = getPlansForProject(db, projectId);
    const dependentPlan = plans.find((plan) => plan.uuid === 'plan-depends-on-review');

    expect(dependentPlan).toBeDefined();
    expect(dependentPlan?.status).toBe('in_progress');
    expect(dependentPlan?.displayStatus).toBe('in_progress');
    expect(dependentPlan?.dependencyUuids).toEqual(['plan-review']);
    expect(dependentPlan?.depsFullyResolved).toBe(false);
  });

  test('getPlanDetail treats needs_review dependencies as resolved', async () => {
    const detail = await getPlanDetail(db, 'plan-depends-on-review');

    expect(detail).not.toBeNull();
    expect(detail?.displayStatus).toBe('in_progress');
    expect(detail?.dependencies).toEqual([
      expect.objectContaining({
        uuid: 'plan-review',
        planId: 106,
        title: 'Needs review plan',
        status: 'needs_review',
        displayStatus: 'needs_review',
        isResolved: true,
      }),
    ]);
  });

  test('deferred review completes implementation but does not complete review', async (): Promise<void> => {
    const activeBefore = getProjectsWithMetadata(db).find(
      (project) => project.id === projectId
    )!.activePlanCount;
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-review',
      planId: 106,
      status: 'review_deferred',
    });
    const project = getProjectsWithMetadata(db).find((project) => project.id === projectId)!;
    expect(project.activePlanCount).toBe(activeBefore - 1);
    expect(project.statusCounts.review_deferred).toBe(1);
    const detail = await getPlanDetail(db, 'plan-depends-on-review');
    expect(detail?.depsFullyResolved).toBe(false);
    expect(detail?.dependencies).toEqual([
      expect.objectContaining({ status: 'review_deferred', isResolved: true }),
    ]);
  });

  test('getPlansForProject treats reviewed dependencies as resolved (does not block dependent)', () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-reviewed-dep',
      planId: 116,
      title: 'Reviewed plan',
      goal: 'Awaiting merge',
      status: 'reviewed',
      priority: 'high',
      filename: '116-reviewed.plan.md',
      sourceCreatedAt: daysAgo(5),
      sourceUpdatedAt: daysAgo(1),
    });

    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-depends-on-reviewed',
      planId: 117,
      title: 'Plan depending on reviewed plan',
      goal: 'Should not be blocked when dependency is reviewed',
      status: 'in_progress',
      priority: 'medium',
      filename: '117-depends-on-reviewed.plan.md',
      sourceCreatedAt: daysAgo(5),
      sourceUpdatedAt: daysAgo(1),
      dependencyUuids: ['plan-reviewed-dep'],
    });

    const plans = getPlansForProject(db, projectId);
    const reviewedPlan = plans.find((plan) => plan.uuid === 'plan-reviewed-dep');
    const dependentPlan = plans.find((plan) => plan.uuid === 'plan-depends-on-reviewed');

    expect(reviewedPlan?.displayStatus).toBe('reviewed');
    expect(dependentPlan?.displayStatus).toBe('in_progress');
    expect(dependentPlan?.depsFullyResolved).toBe(true);
  });

  test('getPlansForProject treats reviewed base plans as fully resolved dependencies', () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-reviewed-base',
      planId: 119,
      title: 'Reviewed base plan',
      goal: 'Base branch is reviewed',
      status: 'reviewed',
      priority: 'high',
      filename: '119-reviewed-base.plan.md',
      sourceCreatedAt: daysAgo(5),
      sourceUpdatedAt: daysAgo(1),
    });

    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-based-on-reviewed',
      planId: 120,
      title: 'Plan based on reviewed plan',
      goal: 'Should have fully resolved stacked dependency',
      status: 'in_progress',
      priority: 'medium',
      filename: '120-based-on-reviewed.plan.md',
      sourceCreatedAt: daysAgo(5),
      sourceUpdatedAt: daysAgo(1),
      basePlanUuid: 'plan-reviewed-base',
    });

    const plans = getPlansForProject(db, projectId);
    const dependentPlan = plans.find((plan) => plan.uuid === 'plan-based-on-reviewed');

    expect(dependentPlan).toBeDefined();
    expect(dependentPlan?.displayStatus).toBe('in_progress');
    expect(dependentPlan?.depsFullyResolved).toBe(true);
  });

  test('getPlansForProject keeps needs_review base plans in the stacked state', () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-based-on-review',
      planId: 121,
      title: 'Plan based on needs-review plan',
      goal: 'Should keep the stacked badge until the base is reviewed',
      status: 'in_progress',
      priority: 'medium',
      filename: '121-based-on-review.plan.md',
      sourceCreatedAt: daysAgo(5),
      sourceUpdatedAt: daysAgo(1),
      basePlanUuid: 'plan-review',
    });

    const plans = getPlansForProject(db, projectId);
    const dependentPlan = plans.find((plan) => plan.uuid === 'plan-based-on-review');

    expect(dependentPlan).toBeDefined();
    expect(dependentPlan?.displayStatus).toBe('in_progress');
    expect(dependentPlan?.depsFullyResolved).toBe(false);
  });

  test('getPlansForProject blocks a pending plan whose base plan has not reached review', () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-pending-base',
      planId: 125,
      title: 'Pending base plan',
      goal: 'Base branch has not progressed to review',
      status: 'in_progress',
      priority: 'high',
      filename: '125-pending-base.plan.md',
      sourceCreatedAt: daysAgo(5),
      sourceUpdatedAt: daysAgo(1),
    });

    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-based-on-pending',
      planId: 126,
      title: 'Plan based on a pending base plan',
      goal: 'Should be blocked until the base reaches review',
      status: 'pending',
      priority: 'medium',
      filename: '126-based-on-pending.plan.md',
      sourceCreatedAt: daysAgo(5),
      sourceUpdatedAt: daysAgo(1),
      basePlanUuid: 'plan-pending-base',
    });

    const plans = getPlansForProject(db, projectId);
    const dependentPlan = plans.find((plan) => plan.uuid === 'plan-based-on-pending');

    expect(dependentPlan).toBeDefined();
    expect(dependentPlan?.status).toBe('pending');
    expect(dependentPlan?.displayStatus).toBe('blocked');
    expect(dependentPlan?.depsFullyResolved).toBe(false);
  });

  test('getPlansForProject requires every dependency to be fully resolved', () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-reviewed-dep-mixed',
      planId: 122,
      title: 'Reviewed dependency in a mixed set',
      goal: 'One dependency is reviewed',
      status: 'reviewed',
      priority: 'medium',
      filename: '122-reviewed-dep-mixed.plan.md',
      sourceCreatedAt: daysAgo(5),
      sourceUpdatedAt: daysAgo(1),
    });

    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-in-progress-dep-mixed',
      planId: 123,
      title: 'Unresolved dependency in a mixed set',
      goal: 'One dependency is still active',
      status: 'in_progress',
      priority: 'medium',
      filename: '123-in-progress-dep-mixed.plan.md',
      sourceCreatedAt: daysAgo(5),
      sourceUpdatedAt: daysAgo(1),
    });

    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-mixed-reviewed-and-open',
      planId: 124,
      title: 'Plan with reviewed and open dependencies',
      goal: 'Should not be fully resolved while one dependency remains active',
      status: 'in_progress',
      priority: 'medium',
      filename: '124-mixed-reviewed-and-open.plan.md',
      sourceCreatedAt: daysAgo(5),
      sourceUpdatedAt: daysAgo(1),
      dependencyUuids: ['plan-reviewed-dep-mixed', 'plan-in-progress-dep-mixed'],
    });

    const plans = getPlansForProject(db, projectId);
    const dependentPlan = plans.find((plan) => plan.uuid === 'plan-mixed-reviewed-and-open');

    expect(dependentPlan).toBeDefined();
    expect(dependentPlan?.displayStatus).toBe('blocked');
    expect(dependentPlan?.dependencyUuids).toEqual([
      'plan-in-progress-dep-mixed',
      'plan-reviewed-dep-mixed',
    ]);
    expect(dependentPlan?.depsFullyResolved).toBe(false);
  });

  test('getProjectsWithMetadata counts reviewed plans in activePlanCount and statusCounts', () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-reviewed-count',
      planId: 118,
      title: 'Reviewed plan for count test',
      status: 'reviewed',
      priority: 'medium',
      filename: '118-reviewed-count.plan.md',
      sourceCreatedAt: daysAgo(5),
      sourceUpdatedAt: daysAgo(1),
    });

    const projects = getProjectsWithMetadata(db);
    const primary = projects.find((p) => p.id === projectId);

    expect(primary?.statusCounts.reviewed).toBe(1);
    // activePlanCount includes reviewed plans
    expect(primary?.activePlanCount).toBeGreaterThanOrEqual(1);
    const expectedActive =
      (primary?.statusCounts.pending ?? 0) +
      (primary?.statusCounts.in_progress ?? 0) +
      (primary?.statusCounts.needs_review ?? 0) +
      (primary?.statusCounts.reviewed ?? 0);
    expect(primary?.activePlanCount).toBe(expectedActive);
  });

  test('getPlansForProject parses PR metadata and computes PR summary statuses in bulk', () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-pending',
      planId: 105,
      title: 'Pending plan',
      goal: 'No dependencies here',
      status: 'pending',
      priority: 'medium',
      filename: '105-pending.plan.md',
      pullRequest: ['https://github.com/example/repo/pull/105'],
      issue: ['https://github.com/example/repo/issues/12'],
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-review',
      planId: 106,
      title: 'Needs review plan',
      goal: 'Awaiting review',
      status: 'needs_review',
      priority: 'high',
      filename: '106-review.plan.md',
      pullRequest: ['https://github.com/example/repo/pull/106'],
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-resolved-dependency',
      planId: 107,
      title: 'Resolved dependency plan',
      goal: 'Should stay in progress when dependencies are done',
      status: 'in_progress',
      priority: 'medium',
      filename: '107-resolved-dependency.plan.md',
      pullRequest: ['https://github.com/example/repo/pull/107'],
    });

    const passingPr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/105',
      owner: 'example',
      repo: 'repo',
      prNumber: 105,
      title: 'Passing PR',
      state: 'open',
      draft: false,
      checkRollupState: 'success',
      lastFetchedAt: recentTimestamp(),
    });
    const failingPr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/106',
      owner: 'example',
      repo: 'repo',
      prNumber: 106,
      title: 'Failing PR',
      state: 'open',
      draft: false,
      checkRollupState: 'failure',
      lastFetchedAt: recentTimestamp(),
    });
    const pendingPr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/107',
      owner: 'example',
      repo: 'repo',
      prNumber: 107,
      title: 'Pending PR',
      state: 'open',
      draft: false,
      checkRollupState: 'pending',
      lastFetchedAt: recentTimestamp(),
    });

    linkPlanToPr(db, 'plan-pending', passingPr.status.id);
    linkPlanToPr(db, 'plan-review', failingPr.status.id);
    linkPlanToPr(db, 'plan-resolved-dependency', pendingPr.status.id);

    const plans = getPlansForProject(db, projectId);

    expect(plans.find((plan) => plan.uuid === 'plan-pending')).toMatchObject({
      pullRequests: ['https://github.com/example/repo/pull/105'],
      issues: ['https://github.com/example/repo/issues/12'],
      prSummaryStatus: 'passing',
    });
    expect(plans.find((plan) => plan.uuid === 'plan-review')?.prSummaryStatus).toBe('failing');
    expect(plans.find((plan) => plan.uuid === 'plan-resolved-dependency')?.prSummaryStatus).toBe(
      'pending'
    );
    expect(plans.find((plan) => plan.uuid === 'plan-parent')?.prSummaryStatus).toBe('none');
  });

  test('getPlansForProject and getPlanDetail use required checks when computing PR status', async () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-required-checks',
      planId: 115,
      title: 'Required checks plan',
      goal: 'Checks should ignore non-required failures',
      status: 'pending',
      priority: 'medium',
      filename: '115-required-checks.plan.md',
      pullRequest: ['https://github.com/example/repo/pull/115'],
    });

    upsertBranchMergeRequirements(db, {
      owner: 'example',
      repo: 'repo',
      branchName: 'main',
      lastFetchedAt: recentTimestamp(),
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

    const pr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/115',
      owner: 'example',
      repo: 'repo',
      prNumber: 115,
      title: 'Required checks PR',
      state: 'open',
      draft: false,
      baseBranch: 'main',
      checkRollupState: 'failure',
      lastFetchedAt: recentTimestamp(),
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

    linkPlanToPr(db, 'plan-required-checks', pr.status.id);

    const plans = getPlansForProject(db, projectId);
    expect(plans.find((plan) => plan.uuid === 'plan-required-checks')).toMatchObject({
      prSummaryStatus: 'passing',
    });

    const detail = await getPlanDetail(db, 'plan-required-checks');
    expect(detail?.prStatuses).toHaveLength(1);
    expect(detail?.prStatuses[0]?.status.check_rollup_state).toBe('success');
    expect(detail?.prStatuses[0]?.checks).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          name: 'required-check',
          conclusion: 'success',
        }),
        expect.objectContaining({
          name: 'optional-check',
          conclusion: 'failure',
        }),
      ])
    );
  });

  test('getPlansForProject treats neutral, cancelled, and skipped PR rollups as passing', () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-neutral-pr',
      planId: 108,
      title: 'Neutral PR plan',
      goal: 'Checks completed without failure',
      status: 'pending',
      priority: 'medium',
      filename: '108-neutral.plan.md',
      pullRequest: ['https://github.com/example/repo/pull/108'],
    });
    const neutralPr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/108',
      owner: 'example',
      repo: 'repo',
      prNumber: 108,
      title: 'Neutral PR',
      state: 'open',
      draft: false,
      checkRollupState: 'neutral',
      lastFetchedAt: recentTimestamp(),
    });

    linkPlanToPr(db, 'plan-neutral-pr', neutralPr.status.id);

    const plans = getPlansForProject(db, projectId);

    expect(plans.find((plan) => plan.uuid === 'plan-neutral-pr')?.prSummaryStatus).toBe('passing');
  });

  test('getPlansForProject and getPlanDetail read cached PR status from plan URLs when plan_pr is missing', async () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-cached-pr-no-junction',
      planId: 109,
      title: 'Cached PR without junction',
      goal: 'Should show cached PR status during SSR',
      status: 'pending',
      priority: 'medium',
      filename: '109-cached-pr.plan.md',
      pullRequest: ['https://github.com/example/repo/pulls/109?tab=checks'],
    });

    upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/109',
      owner: 'example',
      repo: 'repo',
      prNumber: 109,
      title: 'Cached PR 109',
      state: 'open',
      draft: false,
      checkRollupState: 'failure',
      lastFetchedAt: recentTimestamp(),
    });

    const plans = getPlansForProject(db, projectId);
    expect(plans.find((plan) => plan.uuid === 'plan-cached-pr-no-junction')).toMatchObject({
      pullRequests: ['https://github.com/example/repo/pull/109'],
      prSummaryStatus: 'failing',
    });

    const detail = await getPlanDetail(db, 'plan-cached-pr-no-junction');
    expect(detail?.prStatuses).toHaveLength(1);
    expect(detail?.prStatuses[0]?.status).toMatchObject({
      pr_url: 'https://github.com/example/repo/pull/109',
      title: 'Cached PR 109',
    });
  });

  test('invalid pullRequest URLs are surfaced separately without crashing plan list or detail queries', async () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-invalid-pr-url',
      planId: 110,
      title: 'Invalid PR URL plan',
      goal: 'Should surface non-PR URLs in pullRequest',
      status: 'pending',
      priority: 'medium',
      filename: '110-invalid-pr.plan.md',
      pullRequest: ['https://github.com/example/repo/issues/110'],
    });

    const plans = getPlansForProject(db, projectId);
    expect(plans.find((plan) => plan.uuid === 'plan-invalid-pr-url')).toMatchObject({
      pullRequests: [],
      invalidPrUrls: ['https://github.com/example/repo/issues/110'],
      prSummaryStatus: 'none',
    });

    const detail = await getPlanDetail(db, 'plan-invalid-pr-url');
    expect(detail?.pullRequests).toEqual([]);
    expect(detail?.invalidPrUrls).toEqual(['https://github.com/example/repo/issues/110']);
    expect(detail?.prStatuses).toEqual([]);
  });

  test('explicit plan pullRequest URLs override stale plan_pr links in plan list and detail queries', async () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-stale-pr-link',
      planId: 111,
      title: 'Stale PR link plan',
      goal: 'Removed PRs should not show up from stale plan_pr rows',
      status: 'pending',
      priority: 'medium',
      filename: '111-stale-pr-link.plan.md',
      pullRequest: [],
    });

    const stalePr = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/111',
      owner: 'example',
      repo: 'repo',
      prNumber: 111,
      title: 'Stale PR 111',
      state: 'open',
      draft: false,
      checkRollupState: 'failure',
      lastFetchedAt: recentTimestamp(),
    });

    linkPlanToPr(db, 'plan-stale-pr-link', stalePr.status.id);

    const plans = getPlansForProject(db, projectId);
    expect(plans.find((plan) => plan.uuid === 'plan-stale-pr-link')).toMatchObject({
      pullRequests: [],
      prSummaryStatus: 'none',
    });

    const detail = await getPlanDetail(db, 'plan-stale-pr-link');
    expect(detail?.pullRequests).toEqual([]);
    expect(detail?.prStatuses).toEqual([]);
  });

  test('cross-project unresolved dependencies mark a plan as blocked in project lists and detail views', async () => {
    const plans = getPlansForProject(db, projectId);
    const crossProjectDependencyPlan = plans.find(
      (plan) => plan.uuid === 'plan-cross-project-blocked'
    );

    expect(crossProjectDependencyPlan).toBeDefined();
    expect(crossProjectDependencyPlan?.status).toBe('in_progress');
    expect(crossProjectDependencyPlan?.displayStatus).toBe('blocked');

    const detail = await getPlanDetail(db, 'plan-cross-project-blocked');
    expect(detail).not.toBeNull();
    expect(detail?.displayStatus).toBe('blocked');
    expect(detail?.dependencies).toEqual([
      expect.objectContaining({
        uuid: 'other-pending',
        planId: 203,
        title: 'Other project pending plan',
        status: 'pending',
        displayStatus: 'pending',
        isResolved: false,
      }),
    ]);
  });

  test('cross-project done dependencies stay resolved in project lists and detail views', async () => {
    const plans = getPlansForProject(db, projectId);
    const crossProjectDependencyPlan = plans.find((plan) => plan.uuid === 'plan-cross-project');

    expect(crossProjectDependencyPlan).toBeDefined();
    expect(crossProjectDependencyPlan?.status).toBe('in_progress');
    expect(crossProjectDependencyPlan?.displayStatus).toBe('in_progress');

    const detail = await getPlanDetail(db, 'plan-cross-project');
    expect(detail).not.toBeNull();
    expect(detail?.displayStatus).toBe('in_progress');
    expect(detail?.dependencies).toEqual([
      expect.objectContaining({
        uuid: 'other-done',
        planId: 201,
        title: 'Other project done plan',
        status: 'done',
        displayStatus: 'done',
        isResolved: true,
      }),
    ]);
  });

  test('missing dependencies stay blocking in project lists and detail views', async () => {
    const plans = getPlansForProject(db, projectId);
    const missingDependencyPlan = plans.find((plan) => plan.uuid === 'plan-missing-dependency');

    expect(missingDependencyPlan).toBeDefined();
    expect(missingDependencyPlan?.status).toBe('in_progress');
    expect(missingDependencyPlan?.displayStatus).toBe('blocked');
    expect(missingDependencyPlan?.dependencyUuids).toEqual(['nonexistent-plan-uuid']);

    const detail = await getPlanDetail(db, 'plan-missing-dependency');
    expect(detail).not.toBeNull();
    expect(detail?.displayStatus).toBe('blocked');
    expect(detail?.dependencies).toEqual([
      expect.objectContaining({
        uuid: 'nonexistent-plan-uuid',
        planId: null,
        title: null,
        status: null,
        displayStatus: null,
        isResolved: false,
      }),
    ]);
  });

  test('getPlanDetail returns dependency, tag, task, and parent metadata', async () => {
    const detail = await getPlanDetail(db, 'plan-blocked');

    expect(detail).not.toBeNull();
    expect(detail).toMatchObject({
      uuid: 'plan-blocked',
      displayStatus: 'blocked',
      tags: ['backend', 'ui'],
      taskCounts: { done: 1, total: 2 },
      parent: {
        uuid: 'plan-parent',
        planId: 101,
        title: 'Parent plan',
        status: 'done',
        displayStatus: 'done',
        isResolved: true,
      },
    });
    expect(detail?.tasks).toEqual([
      expect.objectContaining({
        taskIndex: 0,
        title: 'Implement query composition',
        done: true,
      }),
      expect.objectContaining({
        taskIndex: 1,
        title: 'Add page filtering',
        done: false,
      }),
    ]);
    expect(detail?.dependencies).toEqual([
      expect.objectContaining({
        uuid: 'plan-dependency-open',
        planId: 102,
        title: 'Open dependency',
        status: 'pending',
        displayStatus: 'pending',
        isResolved: false,
      }),
    ]);
  });

  test('getPlanDetail computes effective base branch and base plan through parent chain', async () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-grandparent-base',
      planId: 120,
      title: 'Grandparent base plan',
      status: 'pending',
      priority: 'medium',
      branch: 'feature/grandparent-base',
      filename: '120-grandparent-base.plan.md',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-parent-base-reference',
      planId: 121,
      title: 'Parent with base plan',
      status: 'pending',
      priority: 'medium',
      basePlanUuid: 'plan-grandparent-base',
      filename: '121-parent-base-reference.plan.md',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-child-inherits-parent-base',
      planId: 122,
      title: 'Child inherits parent base plan',
      status: 'pending',
      priority: 'medium',
      parentUuid: 'plan-parent-base-reference',
      filename: '122-child-inherits-parent-base.plan.md',
    });

    const detail = await getPlanDetail(db, 'plan-child-inherits-parent-base');

    expect(detail).toMatchObject({
      effectiveBaseBranch: 'feature/grandparent-base',
      effectiveBaseBranchSource: 'parentBasePlan',
      effectiveBasePlan: {
        uuid: 'plan-grandparent-base',
        planId: 120,
        title: 'Grandparent base plan',
      },
    });
  });

  test('getPlanDetail includes plans that use the plan as their base plan in dependents', async () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-dependents-base',
      planId: 130,
      title: 'Base for dependents',
      status: 'pending',
      priority: 'medium',
      filename: '130-dependents-base.plan.md',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-dependents-via-base',
      planId: 131,
      title: 'Dependent via base plan',
      status: 'pending',
      priority: 'medium',
      basePlanUuid: 'plan-dependents-base',
      filename: '131-dependents-via-base.plan.md',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-dependents-via-both',
      planId: 132,
      title: 'Dependent via base plan and dependency',
      status: 'pending',
      priority: 'medium',
      basePlanUuid: 'plan-dependents-base',
      dependencyUuids: ['plan-dependents-base'],
      filename: '132-dependents-via-both.plan.md',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-dependents-via-dependency',
      planId: 133,
      title: 'Dependent via dependency',
      status: 'pending',
      priority: 'medium',
      dependencyUuids: ['plan-dependents-base'],
      filename: '133-dependents-via-dependency.plan.md',
    });

    const detail = await getPlanDetail(db, 'plan-dependents-base');

    expect(detail?.dependents.map((dependent) => dependent.uuid).sort()).toEqual([
      'plan-dependents-via-base',
      'plan-dependents-via-both',
      'plan-dependents-via-dependency',
    ]);
    expect(detail?.dependents.find((d) => d.uuid === 'plan-dependents-via-base')).toMatchObject({
      planId: 131,
      title: 'Dependent via base plan',
    });
  });

  test('getPlanDetail warns when base plan is an unfinished epic with one final child', async () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'base-epic-linear',
      planId: 123,
      title: 'Linear base epic',
      status: 'in_progress',
      priority: 'medium',
      epic: true,
      branch: 'feature/base-epic-linear',
      filename: '123-base-epic-linear.plan.md',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'base-epic-linear-child-a',
      planId: 124,
      title: 'Linear child A',
      status: 'done',
      priority: 'medium',
      parentUuid: 'base-epic-linear',
      branch: 'feature/linear-child-a',
      filename: '124-linear-child-a.plan.md',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'base-epic-linear-child-b',
      planId: 125,
      title: 'Linear child B',
      status: 'in_progress',
      priority: 'medium',
      parentUuid: 'base-epic-linear',
      basePlanUuid: 'base-epic-linear-child-a',
      dependencyUuids: ['base-epic-linear-child-a'],
      branch: 'feature/linear-child-b',
      filename: '125-linear-child-b.plan.md',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-uses-linear-epic-base',
      planId: 126,
      title: 'Uses linear epic base',
      status: 'pending',
      priority: 'medium',
      basePlanUuid: 'base-epic-linear',
      filename: '126-uses-linear-epic-base.plan.md',
    });

    const detail = await getPlanDetail(db, 'plan-uses-linear-epic-base');

    expect(detail?.basePlanResolutionWarning).toMatchObject({
      kind: 'epic_base_terminal_child',
      epic: {
        uuid: 'base-epic-linear',
        planId: 123,
        title: 'Linear base epic',
      },
      terminalChildren: [
        {
          uuid: 'base-epic-linear-child-b',
          planId: 125,
          title: 'Linear child B',
        },
      ],
      recommendedBaseBranch: 'feature/linear-child-b',
    });
  });

  test('getPlanDetail warns when unfinished epic base has multiple final children', async () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'base-epic-ambiguous',
      planId: 127,
      title: 'Ambiguous base epic',
      status: 'in_progress',
      priority: 'medium',
      epic: true,
      branch: 'feature/base-epic-ambiguous',
      filename: '127-base-epic-ambiguous.plan.md',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'base-epic-ambiguous-child-a',
      planId: 128,
      title: 'Ambiguous child A',
      status: 'done',
      priority: 'medium',
      parentUuid: 'base-epic-ambiguous',
      branch: 'feature/ambiguous-child-a',
      filename: '128-ambiguous-child-a.plan.md',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'base-epic-ambiguous-child-b',
      planId: 129,
      title: 'Ambiguous child B',
      status: 'done',
      priority: 'medium',
      parentUuid: 'base-epic-ambiguous',
      branch: 'feature/ambiguous-child-b',
      filename: '129-ambiguous-child-b.plan.md',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-uses-ambiguous-epic-base',
      planId: 130,
      title: 'Uses ambiguous epic base',
      status: 'pending',
      priority: 'medium',
      basePlanUuid: 'base-epic-ambiguous',
      filename: '130-uses-ambiguous-epic-base.plan.md',
    });

    const detail = await getPlanDetail(db, 'plan-uses-ambiguous-epic-base');

    expect(detail?.basePlanResolutionWarning).toMatchObject({
      kind: 'epic_base_ambiguous',
      terminalChildren: [
        {
          uuid: 'base-epic-ambiguous-child-a',
          planId: 128,
        },
        {
          uuid: 'base-epic-ambiguous-child-b',
          planId: 129,
        },
      ],
      recommendedBaseBranch: null,
    });
  });

  test('getPlanDetail warns when unfinished epic base has no final child', async () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'base-epic-empty',
      planId: 131,
      title: 'Empty base epic',
      status: 'in_progress',
      priority: 'medium',
      epic: true,
      branch: 'feature/base-epic-empty',
      filename: '131-base-epic-empty.plan.md',
    });
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-uses-empty-epic-base',
      planId: 132,
      title: 'Uses empty epic base',
      status: 'pending',
      priority: 'medium',
      basePlanUuid: 'base-epic-empty',
      filename: '132-uses-empty-epic-base.plan.md',
    });

    const detail = await getPlanDetail(db, 'plan-uses-empty-epic-base');

    expect(detail?.basePlanResolutionWarning).toMatchObject({
      kind: 'epic_base_unresolved',
      terminalChildren: [],
      recommendedBaseBranch: null,
    });
  });

  test('getPlanDetail includes parsed PR metadata and linked PR status details', async () => {
    nonSyncedUpsertPlan(db, projectId, {
      uuid: 'plan-blocked',
      planId: 103,
      title: 'Blocked plan',
      goal: 'Should surface as blocked',
      details: 'This plan depends on unfinished work.',
      status: 'in_progress',
      priority: 'urgent',
      parentUuid: 'plan-parent',
      filename: '103-blocked.plan.md',
      dependencyUuids: ['plan-dependency-open'],
      tags: ['backend', 'ui'],
      tasks: [
        {
          title: 'Implement query composition',
          description: 'Wire list queries together',
          done: true,
        },
        { title: 'Add page filtering', description: 'Expose filters to the UI', done: false },
      ],
      pullRequest: ['https://github.com/example/repo/pull/103'],
      issue: ['https://github.com/example/repo/issues/103'],
    });
    const prDetail = upsertPrStatus(db, {
      prUrl: 'https://github.com/example/repo/pull/103',
      owner: 'example',
      repo: 'repo',
      prNumber: 103,
      title: 'Blocked plan PR',
      state: 'open',
      draft: false,
      reviewDecision: 'APPROVED',
      checkRollupState: 'success',
      lastFetchedAt: recentTimestamp(),
      checks: [
        {
          name: 'unit',
          source: 'check_run',
          status: 'completed',
          conclusion: 'success',
        },
      ],
      reviews: [{ author: 'alice', state: 'APPROVED' }],
      labels: [{ name: 'backend', color: 'ff0000' }],
    });
    linkPlanToPr(db, 'plan-blocked', prDetail.status.id);

    const detail = await getPlanDetail(db, 'plan-blocked');

    expect(detail).not.toBeNull();
    expect(detail).toMatchObject({
      pullRequests: ['https://github.com/example/repo/pull/103'],
      issues: ['https://github.com/example/repo/issues/103'],
      prSummaryStatus: 'passing',
    });
    expect(detail?.prStatuses).toHaveLength(1);
    expect(detail?.prStatuses[0]).toMatchObject({
      status: {
        pr_url: 'https://github.com/example/repo/pull/103',
        title: 'Blocked plan PR',
        check_rollup_state: 'success',
      },
      checks: [{ name: 'unit', source: 'check_run', status: 'completed', conclusion: 'success' }],
      reviews: [{ author: 'alice', state: 'APPROVED' }],
      labels: [{ name: 'backend', color: 'ff0000' }],
    });
  });

  test('getPlanDetail keeps in-progress display status when all dependencies are resolved', async () => {
    const detail = await getPlanDetail(db, 'plan-resolved-dependency');

    expect(detail).not.toBeNull();
    expect(detail?.displayStatus).toBe('in_progress');
    expect(detail?.dependencies).toEqual([
      expect.objectContaining({
        uuid: 'plan-parent',
        planId: 101,
        title: 'Parent plan',
        status: 'done',
        displayStatus: 'done',
        isResolved: true,
      }),
    ]);
  });

  test('getPlanDetail marks mixed resolved and unresolved dependencies as blocked', async () => {
    const detail = await getPlanDetail(db, 'plan-mixed-dependencies');

    expect(detail).not.toBeNull();
    expect(detail?.displayStatus).toBe('blocked');
    expect(detail?.dependencies).toEqual([
      expect.objectContaining({
        uuid: 'plan-dependency-open',
        status: 'pending',
        displayStatus: 'pending',
        isResolved: false,
      }),
      expect.objectContaining({
        uuid: 'plan-parent',
        status: 'done',
        displayStatus: 'done',
        isResolved: true,
      }),
    ]);
  });

  test('getPlanDetail computes derived display status for dependency summaries using targeted queries', async () => {
    const detail = await getPlanDetail(db, 'plan-depends-on-blocked');

    expect(detail).not.toBeNull();
    expect(detail?.displayStatus).toBe('blocked');
    expect(detail?.dependencies).toEqual([
      expect.objectContaining({
        uuid: 'plan-blocked',
        planId: 103,
        title: 'Blocked plan',
        status: 'in_progress',
        displayStatus: 'blocked',
        isResolved: false,
      }),
    ]);
  });

  test('getPlanDetail lists the locked workspace whose plan_id names the plan', async () => {
    const workspace = getWorkspaceByPath(db, '/tmp/workspaces/blocked-plan')!;
    acquireWorkspaceLock(db, workspace.id, {
      lockType: 'pid',
      pid: process.pid,
      hostname: 'devbox',
      command: 'tim agent 103',
    });

    const detail = await getPlanDetail(db, 'plan-blocked');

    expect(detail?.activeWorkspaces).toEqual([
      {
        workspaceId: workspace.id,
        workspacePath: '/tmp/workspaces/blocked-plan',
        lockType: 'pid',
        hostname: 'devbox',
      },
    ]);
  });

  test('getPlanDetail lists no active workspace when the workspace is not locked', async () => {
    // The workspace still names plan 113 in plan_id, but it has no lock.
    const detail = await getPlanDetail(db, 'plan-stale-assignment');

    expect(detail).not.toBeNull();
    expect(detail?.status).toBe('done');
    expect(detail?.activeWorkspaces).toEqual([]);
  });

  test('getPrimaryWorkspacePath returns the primary workspace path for a project', () => {
    recordWorkspace(db, {
      projectId,
      workspacePath: '/tmp/workspaces/standard-primary-query',
      workspaceType: 'standard',
    });
    recordWorkspace(db, {
      projectId,
      workspacePath: '/tmp/workspaces/primary-primary-query',
      workspaceType: 'primary',
    });

    expect(getPrimaryWorkspacePath(db, projectId)).toBe('/tmp/workspaces/primary-primary-query');
    expect(getPrimaryWorkspacePath(db, otherProjectId)).toBeNull();
  });

  test('getPrimaryWorkspacePath prefers the most recently updated primary workspace', () => {
    const firstPrimary = recordWorkspace(db, {
      projectId,
      workspacePath: '/tmp/workspaces/primary-older',
      workspaceType: 'primary',
    });
    const secondPrimary = recordWorkspace(db, {
      projectId,
      workspacePath: '/tmp/workspaces/primary-newer',
      workspaceType: 'primary',
    });

    setWorkspaceUpdatedAt(db, firstPrimary.id, daysAgo(2));
    setWorkspaceUpdatedAt(db, secondPrimary.id, hoursAgo(1));

    expect(getPrimaryWorkspacePath(db, projectId)).toBe('/tmp/workspaces/primary-newer');
  });

  test('getPlansForProject without a projectId returns plans from multiple projects', () => {
    const plans = getPlansForProject(db);

    expect(plans.map((plan) => [plan.projectId, plan.uuid])).toEqual([
      [projectId, 'plan-parent'],
      [projectId, 'plan-dependency-open'],
      [projectId, 'plan-blocked'],
      [projectId, 'plan-recently-done'],
      [projectId, 'plan-pending'],
      [projectId, 'plan-review'],
      [projectId, 'plan-resolved-dependency'],
      [projectId, 'plan-mixed-dependencies'],
      [projectId, 'plan-cross-project'],
      [projectId, 'plan-cross-project-blocked'],
      [projectId, 'plan-depends-on-blocked'],
      [projectId, 'plan-missing-dependency'],
      [projectId, 'plan-stale-assignment'],
      [projectId, 'plan-depends-on-review'],
      [otherProjectId, 'other-done'],
      [otherProjectId, 'other-cancelled'],
      [otherProjectId, 'other-pending'],
    ]);
  });

  test('getWorkspacesForProject returns lock info and recently active flags', () => {
    const primaryWorkspace = recordWorkspace(db, {
      projectId,
      workspacePath: '/tmp/workspaces/primary-workspace',
      branch: 'feature/primary-workspace',
      name: 'Primary workspace',
    });
    patchWorkspace(db, primaryWorkspace.workspace_path, { workspaceType: 'primary' });
    setWorkspaceUpdatedAt(db, primaryWorkspace.id, daysAgo(5));

    const lockedWorkspace = recordWorkspace(db, {
      projectId,
      workspacePath: '/tmp/workspaces/locked-workspace',
      branch: 'feature/locked-workspace',
      name: 'Locked workspace',
    });
    setWorkspaceUpdatedAt(db, lockedWorkspace.id, daysAgo(5));
    acquireWorkspaceLock(db, lockedWorkspace.id, {
      lockType: 'persistent',
      hostname: 'devbox',
      command: 'tim agent',
    });

    const recentWorkspace = recordWorkspace(db, {
      projectId,
      workspacePath: '/tmp/workspaces/recent-workspace',
      branch: 'feature/recent-workspace',
      name: 'Recent workspace',
    });
    setWorkspaceUpdatedAt(db, recentWorkspace.id, hoursAgo(6));

    const autoWorkspace = recordWorkspace(db, {
      projectId,
      workspacePath: '/tmp/workspaces/auto-workspace',
      branch: 'feature/auto-workspace',
      name: 'Auto workspace',
    });
    patchWorkspace(db, autoWorkspace.workspace_path, { workspaceType: 'auto' });
    setWorkspaceUpdatedAt(db, autoWorkspace.id, daysAgo(5));

    const staleWorkspace = recordWorkspace(db, {
      projectId,
      workspacePath: '/tmp/workspaces/stale-workspace',
      branch: 'feature/stale-workspace',
      name: 'Stale workspace',
    });
    setWorkspaceUpdatedAt(db, staleWorkspace.id, daysAgo(4));

    const workspaces = getWorkspacesForProject(db, projectId);

    expect(workspaces.map((workspace) => workspace.workspacePath)).toEqual([
      '/tmp/workspaces/stale-assignment',
      '/tmp/workspaces/blocked-plan',
      '/tmp/workspaces/recent-workspace',
      '/tmp/workspaces/auto-workspace',
      '/tmp/workspaces/locked-workspace',
      '/tmp/workspaces/primary-workspace',
      '/tmp/workspaces/stale-workspace',
    ]);
    expect(workspaces).toEqual(
      expect.arrayContaining([
        expect.objectContaining({
          workspacePath: '/tmp/workspaces/primary-workspace',
          workspaceType: 'primary',
          isLocked: false,
          isRecentlyActive: true,
          lockInfo: null,
        }),
        expect.objectContaining({
          workspacePath: '/tmp/workspaces/locked-workspace',
          workspaceType: 'standard',
          isLocked: true,
          isRecentlyActive: true,
          lockInfo: {
            type: 'persistent',
            command: 'tim agent',
            hostname: 'devbox',
          },
        }),
        expect.objectContaining({
          workspacePath: '/tmp/workspaces/recent-workspace',
          isRecentlyActive: true,
        }),
        expect.objectContaining({
          workspacePath: '/tmp/workspaces/auto-workspace',
          workspaceType: 'auto',
          isLocked: false,
          isRecentlyActive: true,
          lockInfo: null,
        }),
        expect.objectContaining({
          workspacePath: '/tmp/workspaces/stale-workspace',
          workspaceType: 'standard',
          isLocked: false,
          isRecentlyActive: false,
          lockInfo: null,
        }),
      ])
    );
  });

  test('getWorkspacesForProject removes stale pid locks before returning data', () => {
    const workspace = recordWorkspace(db, {
      projectId,
      workspacePath: '/tmp/workspaces/stale-lock-cleanup',
      branch: 'feature/stale-lock-cleanup',
    });
    setWorkspaceUpdatedAt(db, workspace.id, daysAgo(5));
    acquireWorkspaceLock(db, workspace.id, {
      lockType: 'pid',
      pid: process.pid,
      hostname: 'devbox',
      command: 'tim agent',
    });
    db.prepare('UPDATE workspace_lock SET pid = ?, started_at = ? WHERE workspace_id = ?').run(
      999_999,
      daysAgo(2),
      workspace.id
    );

    const workspaces = getWorkspacesForProject(db, projectId);
    const staleLockWorkspace = workspaces.find(
      (entry) => entry.workspacePath === '/tmp/workspaces/stale-lock-cleanup'
    );

    expect(staleLockWorkspace).toMatchObject({
      isLocked: false,
      lockInfo: null,
      isRecentlyActive: false,
    });
    expect(getWorkspaceLock(db, workspace.id)).toBeNull();
  });

  test('getWorkspacesForProject without a projectId returns workspaces across projects', () => {
    recordWorkspace(db, {
      projectId: otherProjectId,
      workspacePath: '/tmp/workspaces/other-project-workspace',
      branch: 'feature/other-project',
      name: 'Other project workspace',
    });

    const workspaces = getWorkspacesForProject(db);

    expect(workspaces.map((workspace) => workspace.projectId)).toContain(projectId);
    expect(workspaces.map((workspace) => workspace.projectId)).toContain(otherProjectId);
    expect(
      workspaces.find(
        (workspace) => workspace.workspacePath === '/tmp/workspaces/other-project-workspace'
      )
    ).toMatchObject({
      projectId: otherProjectId,
      name: 'Other project workspace',
    });
  });

  test('getWorkspaceDetail returns null when the workspace does not exist', () => {
    expect(getWorkspaceDetail(db, 999_999)).toBeNull();
  });

  test('getWorkspaceDetail returns an unlocked workspace with detail fields', () => {
    const workspace = recordWorkspace(db, {
      projectId,
      workspacePath: '/tmp/workspaces/detail-unlocked',
      branch: 'feature/detail-unlocked',
      name: 'Detail unlocked workspace',
      description: 'Workspace for detail view coverage',
      planId: 'plan-pending',
      planTitle: 'Pending plan',
    });
    const updatedAt = daysAgo(4);
    setWorkspaceUpdatedAt(db, workspace.id, updatedAt);

    expect(getWorkspaceDetail(db, workspace.id)).toEqual({
      id: workspace.id,
      projectId,
      workspacePath: '/tmp/workspaces/detail-unlocked',
      name: 'Detail unlocked workspace',
      branch: 'feature/detail-unlocked',
      planId: 'plan-pending',
      planTitle: 'Pending plan',
      workspaceType: 'standard',
      isLocked: false,
      lockInfo: null,
      updatedAt,
      isRecentlyActive: false,
      description: 'Workspace for detail view coverage',
      createdAt: workspace.created_at,
      lockStartedAt: null,
      lockPid: null,
    });
  });

  test('getWorkspaceDetail returns persistent lock details', () => {
    const workspace = recordWorkspace(db, {
      projectId,
      workspacePath: '/tmp/workspaces/detail-persistent-lock',
      branch: 'feature/detail-persistent-lock',
      name: 'Persistent lock workspace',
    });
    const updatedAt = daysAgo(5);
    setWorkspaceUpdatedAt(db, workspace.id, updatedAt);
    acquireWorkspaceLock(db, workspace.id, {
      lockType: 'persistent',
      hostname: 'devbox',
      command: 'web: manual lock',
    });

    const detail = getWorkspaceDetail(db, workspace.id);

    expect(detail).toMatchObject({
      id: workspace.id,
      projectId,
      workspacePath: '/tmp/workspaces/detail-persistent-lock',
      workspaceType: 'standard',
      isLocked: true,
      lockInfo: {
        type: 'persistent',
        command: 'web: manual lock',
        hostname: 'devbox',
      },
      updatedAt,
      isRecentlyActive: true,
      lockPid: null,
    });
    expect(detail?.lockStartedAt).toEqual(expect.any(String));
  });

  test('getWorkspaceDetail includes pid lock details', () => {
    const workspace = recordWorkspace(db, {
      projectId,
      workspacePath: '/tmp/workspaces/detail-pid-lock',
      branch: 'feature/detail-pid-lock',
      name: 'PID lock workspace',
    });
    const updatedAt = daysAgo(5);
    setWorkspaceUpdatedAt(db, workspace.id, updatedAt);
    acquireWorkspaceLock(db, workspace.id, {
      lockType: 'pid',
      pid: process.pid,
      hostname: 'devbox',
      command: 'tim agent --plan 259',
    });

    const detail = getWorkspaceDetail(db, workspace.id);

    expect(detail).toMatchObject({
      id: workspace.id,
      projectId,
      workspacePath: '/tmp/workspaces/detail-pid-lock',
      workspaceType: 'standard',
      isLocked: true,
      lockInfo: {
        type: 'pid',
        command: 'tim agent --plan 259',
        hostname: 'devbox',
      },
      updatedAt,
      isRecentlyActive: true,
      lockPid: process.pid,
    });
    expect(detail?.lockStartedAt).toEqual(expect.any(String));
  });

  describe('getPlanDetail artifacts', () => {
    let artifactTempDir: string;
    let savedXdgDataHome: string | undefined;

    beforeAll(async () => {
      artifactTempDir = await fs.mkdtemp(path.join(os.tmpdir(), 'tim-db-queries-artifact-test-'));
    });

    beforeEach(() => {
      savedXdgDataHome = process.env.XDG_DATA_HOME;
      process.env.XDG_DATA_HOME = path.join(artifactTempDir, 'data');
    });

    afterEach(() => {
      if (savedXdgDataHome === undefined) {
        delete process.env.XDG_DATA_HOME;
      } else {
        process.env.XDG_DATA_HOME = savedXdgDataHome;
      }
    });

    afterAll(async () => {
      await fs.rm(artifactTempDir, { recursive: true, force: true });
    });

    test('getPlanDetail returns empty artifacts array when plan has none', async () => {
      const detail = await getPlanDetail(db, 'plan-parent');
      expect(detail).not.toBeNull();
      expect(detail?.artifacts).toEqual([]);
      expect(detail?.proofSummary).toBeNull();
    });

    test('getPlanDetail has the newest proof result', async () => {
      const insert = (runId: string, state: 'pass' | 'fail'): void => {
        insertProofRun(db, {
          runId,
          planUuid: 'plan-parent',
          projectId,
          overall: state === 'pass' ? 'passed' : 'failed',
          result: {
            scenarios: [
              { id: 'AS-1', source: 'acceptance', title: 'One', checks: [{ title: 'A', state }] },
            ],
            fixLoop: { sessions: 2, stopReason: 'limit' },
          },
          checkedCommit: null,
          baseCommit: null,
        });
      };
      insert('run-1', 'pass');
      insert('run-2', 'fail');

      const detail = await getPlanDetail(db, 'plan-parent');
      expect(detail?.proofSummary).toMatchObject({
        kind: 'result',
        runId: 'run-2',
        overall: 'failed',
        counts: { fail: 1, pass: 0, not_verified: 0, outdated: 0 },
        fixSessions: 2,
        fixableFailures: 1,
        failureSentence: expect.stringContaining('It ran 2 fix sessions'),
      });
    });

    test('getPlanDetail says when the newest proof result is not readable', async () => {
      const run = insertProofRun(db, {
        runId: 'run-broken',
        planUuid: 'plan-parent',
        projectId,
        overall: 'passed',
        result: { scenarios: [] },
        checkedCommit: null,
        baseCommit: null,
      });
      db.prepare("UPDATE proof_run SET result_json = '{' WHERE id = ?").run(run.id);

      const detail = await getPlanDetail(db, 'plan-parent');
      expect(detail?.proofSummary).toEqual({
        kind: 'unreadable',
        runId: 'run-broken',
        createdAt: run.createdAt,
      });
    });

    test('getPlanDetail marks proof artifacts without a stored result', async () => {
      insertArtifact(db, {
        uuid: 'aaaaaaaa-0000-4000-8000-0000000000aa',
        planUuid: 'plan-parent',
        projectUuid: 'test-project-uuid',
        filename: 'report.md',
        mimeType: 'text/markdown',
        size: 5,
        sha256: 'abc123',
        storagePath: path.join(artifactTempDir, 'data', 'artifacts', 'report.md'),
        message: 'tim-proof:old run',
      });

      const detail = await getPlanDetail(db, 'plan-parent');
      expect(detail?.proofSummary).toEqual({ kind: 'old_artifacts' });
    });

    test('getPlanDetail returns active artifacts for a plan', async () => {
      const storagePath = path.join(artifactTempDir, 'data', 'artifacts', 'file.txt');
      await fs.mkdir(path.dirname(storagePath), { recursive: true });
      await fs.writeFile(storagePath, 'hello');

      insertArtifact(db, {
        uuid: 'aaaaaaaa-0000-4000-8000-000000000001',
        planUuid: 'plan-parent',
        projectUuid: 'test-project-uuid',
        filename: 'file.txt',
        mimeType: 'text/plain',
        size: 5,
        sha256: 'abc123',
        storagePath,
        message: 'test artifact',
      });

      const detail = await getPlanDetail(db, 'plan-parent');
      expect(detail).not.toBeNull();
      expect(detail?.artifacts).toHaveLength(1);
      expect(detail?.artifacts[0]).toMatchObject({
        uuid: 'aaaaaaaa-0000-4000-8000-000000000001',
        filename: 'file.txt',
        mimeType: 'text/plain',
        size: 5,
        message: 'test artifact',
      });
    });

    test('getPlanDetail hides soft-deleted artifacts by default', async () => {
      const storagePath = path.join(artifactTempDir, 'data', 'artifacts', 'visible.txt');
      await fs.mkdir(path.dirname(storagePath), { recursive: true });
      await fs.writeFile(storagePath, 'hello');

      insertArtifact(db, {
        uuid: 'bbbbbbbb-0000-4000-8000-000000000001',
        planUuid: 'plan-blocked',
        projectUuid: 'test-project-uuid',
        filename: 'visible.txt',
        mimeType: 'text/plain',
        size: 5,
        sha256: 'abc123',
        storagePath,
      });

      insertArtifact(db, {
        uuid: 'bbbbbbbb-0000-4000-8000-000000000002',
        planUuid: 'plan-blocked',
        projectUuid: 'test-project-uuid',
        filename: 'deleted.txt',
        mimeType: 'text/plain',
        size: 5,
        sha256: 'def456',
        storagePath: '/nonexistent/deleted.txt',
        deletedAt: '2026-01-01T00:00:00.000Z',
      });

      const detail = await getPlanDetail(db, 'plan-blocked');
      expect(detail?.artifacts).toHaveLength(1);
      expect(detail?.artifacts[0].uuid).toBe('bbbbbbbb-0000-4000-8000-000000000001');
    });

    test('getPlanDetail includes soft-deleted when includeDeletedArtifacts is true', async () => {
      const storagePath = path.join(artifactTempDir, 'data', 'artifacts', 'inc-visible.txt');
      await fs.mkdir(path.dirname(storagePath), { recursive: true });
      await fs.writeFile(storagePath, 'hello');

      insertArtifact(db, {
        uuid: 'cccccccc-0000-4000-8000-000000000001',
        planUuid: 'plan-dependency-open',
        projectUuid: 'test-project-uuid',
        filename: 'inc-visible.txt',
        mimeType: 'text/plain',
        size: 5,
        sha256: 'abc123',
        storagePath,
      });

      insertArtifact(db, {
        uuid: 'cccccccc-0000-4000-8000-000000000002',
        planUuid: 'plan-dependency-open',
        projectUuid: 'test-project-uuid',
        filename: 'inc-deleted.txt',
        mimeType: 'text/plain',
        size: 5,
        sha256: 'def456',
        storagePath: '/nonexistent/inc-deleted.txt',
        deletedAt: '2026-01-01T00:00:00.000Z',
      });

      const defaultDetail = await getPlanDetail(db, 'plan-dependency-open');
      expect(defaultDetail?.artifacts).toHaveLength(1);

      const fullDetail = await getPlanDetail(db, 'plan-dependency-open', undefined, {
        includeDeletedArtifacts: true,
      });
      expect(fullDetail?.artifacts).toHaveLength(2);
      const uuids = fullDetail?.artifacts.map((a) => a.uuid).toSorted();
      expect(uuids).toEqual([
        'cccccccc-0000-4000-8000-000000000001',
        'cccccccc-0000-4000-8000-000000000002',
      ]);
    });

    test('getPlanDetail reports a missing file when storage file is absent', async () => {
      insertArtifact(db, {
        uuid: 'dddddddd-0000-4000-8000-000000000001',
        planUuid: 'plan-pending',
        projectUuid: 'test-project-uuid',
        filename: 'missing.txt',
        mimeType: 'text/plain',
        size: 5,
        sha256: 'abc123',
        storagePath: '/nonexistent/path/missing.txt',
      });

      const detail = await getPlanDetail(db, 'plan-pending');
      expect(detail?.artifacts).toHaveLength(1);
      expect(detail?.artifacts[0].fileExists).toBe(false);
    });

    test('getPlanDetail reports that the file exists when it is present', async () => {
      const storagePath = path.join(artifactTempDir, 'data', 'artifacts', 'local.txt');
      await fs.mkdir(path.dirname(storagePath), { recursive: true });
      await fs.writeFile(storagePath, 'local');

      insertArtifact(db, {
        uuid: '22222222-aaaa-4000-8000-000000000001',
        planUuid: 'plan-mixed-dependencies',
        projectUuid: 'test-project-uuid',
        filename: 'local.txt',
        mimeType: 'text/plain',
        size: 5,
        sha256: 'abc123',
        storagePath,
      });

      const detail = await getPlanDetail(db, 'plan-mixed-dependencies');
      expect(detail?.artifacts[0].fileExists).toBe(true);
    });
  });
});

function seedPrimaryProject(db: Database, projectId: number): void {
  const oldTimestamp = daysAgo(20);
  const recentTimestamp = daysAgo(2);

  nonSyncedUpsertPlan(db, projectId, {
    uuid: 'plan-parent',
    planId: 101,
    title: 'Parent plan',
    goal: 'Shared parent for detail rendering',
    status: 'done',
    priority: 'medium',
    filename: '101-parent.plan.md',
    sourceCreatedAt: oldTimestamp,
    sourceUpdatedAt: oldTimestamp,
  });

  nonSyncedUpsertPlan(db, projectId, {
    uuid: 'plan-dependency-open',
    planId: 102,
    title: 'Open dependency',
    goal: 'Still pending',
    status: 'pending',
    priority: 'high',
    filename: '102-open.plan.md',
    sourceCreatedAt: oldTimestamp,
    sourceUpdatedAt: oldTimestamp,
  });

  nonSyncedUpsertPlan(db, projectId, {
    uuid: 'plan-blocked',
    planId: 103,
    title: 'Blocked plan',
    goal: 'Should surface as blocked',
    details: 'This plan depends on unfinished work.',
    status: 'in_progress',
    priority: 'urgent',
    parentUuid: 'plan-parent',
    filename: '103-blocked.plan.md',
    sourceCreatedAt: oldTimestamp,
    sourceUpdatedAt: recentTimestamp,
    dependencyUuids: ['plan-dependency-open'],
    tags: ['backend', 'ui'],
    tasks: [
      {
        title: 'Implement query composition',
        description: 'Wire list queries together',
        done: true,
      },
      { title: 'Add page filtering', description: 'Expose filters to the UI', done: false },
    ],
  });

  nonSyncedUpsertPlan(db, projectId, {
    uuid: 'plan-recently-done',
    planId: 104,
    title: 'Recently done plan',
    goal: 'Done within the recent window',
    status: 'done',
    priority: 'low',
    filename: '104-recent.plan.md',
    sourceCreatedAt: oldTimestamp,
    sourceUpdatedAt: recentTimestamp,
  });

  nonSyncedUpsertPlan(db, projectId, {
    uuid: 'plan-pending',
    planId: 105,
    title: 'Pending plan',
    goal: 'No dependencies here',
    status: 'pending',
    priority: 'medium',
    filename: '105-pending.plan.md',
    sourceCreatedAt: oldTimestamp,
    sourceUpdatedAt: oldTimestamp,
  });

  nonSyncedUpsertPlan(db, projectId, {
    uuid: 'plan-review',
    planId: 106,
    title: 'Needs review plan',
    goal: 'Awaiting review',
    status: 'needs_review',
    priority: 'high',
    filename: '106-review.plan.md',
    sourceCreatedAt: oldTimestamp,
    sourceUpdatedAt: oldTimestamp,
  });

  nonSyncedUpsertPlan(db, projectId, {
    uuid: 'plan-resolved-dependency',
    planId: 107,
    title: 'Resolved dependency plan',
    goal: 'Should stay in progress when dependencies are done',
    status: 'in_progress',
    priority: 'medium',
    filename: '107-resolved-dependency.plan.md',
    sourceCreatedAt: oldTimestamp,
    sourceUpdatedAt: recentTimestamp,
    dependencyUuids: ['plan-parent'],
  });

  nonSyncedUpsertPlan(db, projectId, {
    uuid: 'plan-depends-on-review',
    planId: 114,
    title: 'Plan depending on review',
    goal: 'Should stay in progress when dependency needs review',
    status: 'in_progress',
    priority: 'medium',
    filename: '114-depends-on-review.plan.md',
    sourceCreatedAt: oldTimestamp,
    sourceUpdatedAt: recentTimestamp,
    dependencyUuids: ['plan-review'],
  });

  nonSyncedUpsertPlan(db, projectId, {
    uuid: 'plan-mixed-dependencies',
    planId: 108,
    title: 'Mixed dependency plan',
    goal: 'Should be blocked when any dependency is unresolved',
    status: 'in_progress',
    priority: 'high',
    filename: '108-mixed-dependencies.plan.md',
    sourceCreatedAt: oldTimestamp,
    sourceUpdatedAt: recentTimestamp,
    dependencyUuids: ['plan-dependency-open', 'plan-parent'],
  });

  nonSyncedUpsertPlan(db, projectId, {
    uuid: 'plan-cross-project',
    planId: 109,
    title: 'Cross-project resolved dependency plan',
    goal: 'Should stay in progress when the external dependency is done',
    status: 'in_progress',
    priority: 'medium',
    filename: '109-cross-project.plan.md',
    sourceCreatedAt: oldTimestamp,
    sourceUpdatedAt: recentTimestamp,
    dependencyUuids: ['other-done'],
  });

  nonSyncedUpsertPlan(db, projectId, {
    uuid: 'plan-cross-project-blocked',
    planId: 110,
    title: 'Cross-project blocked dependency plan',
    goal: 'Should be blocked when the external dependency is unfinished',
    status: 'in_progress',
    priority: 'high',
    filename: '110-cross-project-blocked.plan.md',
    sourceCreatedAt: oldTimestamp,
    sourceUpdatedAt: recentTimestamp,
    dependencyUuids: ['other-pending'],
  });

  nonSyncedUpsertPlan(db, projectId, {
    uuid: 'plan-depends-on-blocked',
    planId: 111,
    title: 'Plan depending on blocked plan',
    goal: 'Ensures detail queries derive dependency display statuses',
    status: 'in_progress',
    priority: 'medium',
    filename: '111-depends-on-blocked.plan.md',
    sourceCreatedAt: oldTimestamp,
    sourceUpdatedAt: recentTimestamp,
    dependencyUuids: ['plan-blocked'],
  });

  nonSyncedUpsertPlan(db, projectId, {
    uuid: 'plan-missing-dependency',
    planId: 112,
    title: 'Plan with missing dependency',
    goal: 'Should be blocked when dependency is missing',
    status: 'in_progress',
    priority: 'medium',
    filename: '112-missing-dependency.plan.md',
    sourceCreatedAt: oldTimestamp,
    sourceUpdatedAt: recentTimestamp,
    dependencyUuids: ['nonexistent-plan-uuid'],
  });

  recordWorkspace(db, {
    projectId,
    taskId: 'task-blocked-plan',
    workspacePath: '/tmp/workspaces/blocked-plan',
    branch: 'feature/blocked-plan',
    planId: '103',
    planTitle: 'Blocked plan',
  });

  // A done plan that the plan_id of an unlocked workspace still names.
  nonSyncedUpsertPlan(db, projectId, {
    uuid: 'plan-stale-assignment',
    planId: 113,
    title: 'Plan with stale assignment status',
    goal: 'Verifies getPlanDetail returns live plan status on assignment',
    status: 'done',
    priority: 'medium',
    filename: '113-stale-assignment.plan.md',
    sourceCreatedAt: oldTimestamp,
    sourceUpdatedAt: recentTimestamp,
  });

  recordWorkspace(db, {
    projectId,
    taskId: 'task-stale-assignment',
    workspacePath: '/tmp/workspaces/stale-assignment',
    branch: 'feature/stale-assignment',
    planId: '113',
    planTitle: 'Plan with stale assignment status',
  });
}

function seedSecondaryProject(db: Database, projectId: number): void {
  const timestamp = daysAgo(15);

  nonSyncedUpsertPlan(db, projectId, {
    uuid: 'other-done',
    planId: 201,
    title: 'Other project done plan',
    status: 'done',
    priority: 'medium',
    filename: '201-done.plan.md',
    sourceCreatedAt: timestamp,
    sourceUpdatedAt: timestamp,
  });

  nonSyncedUpsertPlan(db, projectId, {
    uuid: 'other-cancelled',
    planId: 202,
    title: 'Other project cancelled plan',
    status: 'cancelled',
    priority: 'low',
    filename: '202-cancelled.plan.md',
    sourceCreatedAt: timestamp,
    sourceUpdatedAt: timestamp,
  });

  nonSyncedUpsertPlan(db, projectId, {
    uuid: 'other-pending',
    planId: 203,
    title: 'Other project pending plan',
    status: 'pending',
    priority: 'high',
    filename: '203-pending.plan.md',
    sourceCreatedAt: timestamp,
    sourceUpdatedAt: timestamp,
  });
}

function daysAgo(days: number): string {
  return new Date(Date.now() - days * 24 * 60 * 60 * 1000).toISOString();
}

function hoursAgo(hours: number): string {
  return new Date(Date.now() - hours * 60 * 60 * 1000).toISOString();
}

function recentTimestamp(): string {
  return new Date().toISOString();
}

function setWorkspaceUpdatedAt(db: Database, workspaceId: number, updatedAt: string): void {
  db.prepare('UPDATE workspace SET updated_at = ? WHERE id = ?').run(updatedAt, workspaceId);
}

describe('computeCanUpdateDocs', () => {
  const SOME_TIMESTAMP = '2026-01-15T10:00:00.000Z';

  test('returns true when docsUpdatedAt is null and mode is after-completion', () => {
    expect(
      computeCanUpdateDocs(
        makeFinishExecutorPlan({ docsUpdatedAt: null, lessonsAppliedAt: SOME_TIMESTAMP }),
        { updateDocsMode: 'after-completion' }
      )
    ).toBe(true);
  });

  test('returns true when docsUpdatedAt is null and mode is after-iteration', () => {
    expect(
      computeCanUpdateDocs(
        makeFinishExecutorPlan({ docsUpdatedAt: null, lessonsAppliedAt: SOME_TIMESTAMP }),
        { updateDocsMode: 'after-iteration' }
      )
    ).toBe(true);
  });

  test('returns false when docsUpdatedAt is null and mode is never', () => {
    expect(
      computeCanUpdateDocs(
        makeFinishExecutorPlan({ docsUpdatedAt: null, lessonsAppliedAt: SOME_TIMESTAMP }),
        { updateDocsMode: 'never' }
      )
    ).toBe(false);
  });

  test('returns false when docsUpdatedAt is null and mode is undefined (defaults to never)', () => {
    expect(
      computeCanUpdateDocs(
        makeFinishExecutorPlan({ docsUpdatedAt: null, lessonsAppliedAt: SOME_TIMESTAMP }),
        {}
      )
    ).toBe(false);
  });

  test('returns true when lessonsAppliedAt is null and applyLessons is true', () => {
    expect(
      computeCanUpdateDocs(
        makeFinishExecutorPlan({ docsUpdatedAt: SOME_TIMESTAMP, lessonsAppliedAt: null }),
        { applyLessons: true }
      )
    ).toBe(true);
  });

  test('returns false when lessonsAppliedAt is null and applyLessons is false', () => {
    expect(
      computeCanUpdateDocs(
        makeFinishExecutorPlan({ docsUpdatedAt: SOME_TIMESTAMP, lessonsAppliedAt: null }),
        { applyLessons: false }
      )
    ).toBe(false);
  });

  test('returns false when lessonsAppliedAt is null and applyLessons is undefined', () => {
    expect(
      computeCanUpdateDocs(
        makeFinishExecutorPlan({ docsUpdatedAt: SOME_TIMESTAMP, lessonsAppliedAt: null }),
        {}
      )
    ).toBe(false);
  });

  test('returns false when both timestamps are set regardless of config', () => {
    expect(
      computeCanUpdateDocs(
        makeFinishExecutorPlan({
          docsUpdatedAt: SOME_TIMESTAMP,
          lessonsAppliedAt: SOME_TIMESTAMP,
        }),
        {
          updateDocsMode: 'after-completion',
          applyLessons: true,
        }
      )
    ).toBe(false);
  });

  test('returns true when both timestamps are null with active config', () => {
    expect(
      computeCanUpdateDocs(
        makeFinishExecutorPlan({ docsUpdatedAt: null, lessonsAppliedAt: null }),
        {
          updateDocsMode: 'after-completion',
          applyLessons: true,
        }
      )
    ).toBe(true);
  });

  test('returns false when docsUpdatedAt is set and lessonsAppliedAt is set', () => {
    expect(
      computeCanUpdateDocs(
        makeFinishExecutorPlan({
          docsUpdatedAt: SOME_TIMESTAMP,
          lessonsAppliedAt: SOME_TIMESTAMP,
        }),
        {
          updateDocsMode: 'never',
          applyLessons: false,
        }
      )
    ).toBe(false);
  });

  test('returns false for epics with no follow-up items even when finish work would otherwise be needed', () => {
    expect(
      computeCanUpdateDocs(
        makeFinishExecutorPlan({
          docsUpdatedAt: null,
          lessonsAppliedAt: null,
          epic: true,
          tasks: [],
        }),
        {
          updateDocsMode: 'after-completion',
          applyLessons: true,
        }
      )
    ).toBe(false);
  });

  const doneItem = { id: 1, taskIndex: 0, title: 'Done', description: '', done: true };
  const openItem = { id: 2, taskIndex: 1, title: 'Open', description: '', done: false };

  test('returns false for epics whose follow-up items are all done', () => {
    expect(
      computeCanUpdateDocs(makeFinishExecutorPlan({ epic: true, tasks: [doneItem] }), {
        updateDocsMode: 'after-completion',
      })
    ).toBe(false);
  });

  test('returns true for epics with an open follow-up item when finish work is needed', () => {
    expect(
      computeCanUpdateDocs(makeFinishExecutorPlan({ epic: true, tasks: [doneItem, openItem] }), {
        updateDocsMode: 'after-completion',
      })
    ).toBe(true);
  });
});
