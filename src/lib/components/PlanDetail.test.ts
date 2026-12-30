import { render } from 'svelte/server';
import { describe, expect, test, vi } from 'vitest';

import type { PlanDetail } from '#lib/server/db_queries.js';
import type { PrStatusRow } from '$tim/db/pr_status.js';
import type { ReviewWithIssueCounts } from '$tim/db/review.js';
import type { PrStatusDetailWithRequiredChecks } from '#lib/server/required_check_rollup.js';
import PlanDetailComponent from './PlanDetail.svelte';

vi.mock(
  '#lib/remote/launch_state.remote.js',
  () => import('#lib/test-utils/launch_state_mock.svelte.js')
);
vi.mock('$app/navigation', () => ({
  afterNavigate: vi.fn(),
  refreshAll: vi.fn(),
}));

vi.mock('#lib/remote/plan_actions.remote.js', () => ({
  startGenerate: vi.fn(),
  startAgent: vi.fn(),
  startChat: vi.fn(),
  startRebase: vi.fn(),
  startMerge: vi.fn(),
  startReview: vi.fn(),
  startAutoreview: vi.fn(),
  startShell: vi.fn(),
  startUpdateDocs: vi.fn(),
  startCreatePr: vi.fn(),
  startPrStack: vi.fn(),
  startAgentMulti: vi.fn(),
  startPlanReviewGuide: vi.fn(),
  startProof: vi.fn(),
  finishPlanQuick: vi.fn(),
}));

vi.mock('#lib/remote/plan_metadata.remote.js', () => ({
  updatePlanMetadata: vi.fn(),
}));

vi.mock('#lib/remote/review_issue_actions.remote.js', () => ({
  removeReviewIssue: vi.fn(),
  convertReviewIssueToTask: vi.fn(),
  convertAllReviewIssuesToTasks: vi.fn(),
  clearReviewIssues: vi.fn(),
}));

vi.mock('./PrStatusSection.svelte', () => ({
  default: () => '',
}));

vi.mock('./CopyButton.svelte', () => ({
  default: () => '',
}));

vi.mock('./PlanArtifactsList.svelte', () => ({
  default: () => '',
}));

vi.mock('./PlanArtifactUploader.svelte', () => ({
  default: () => '',
}));

vi.mock('./ActionButtonWithDropdown.svelte', () => ({
  default: (
    payload: { push: (content: string) => void },
    props: {
      primary: { label: string } | null;
      menuItems?: Array<{ label: string }>;
      fixedActions?: Array<{ label: string }>;
    }
  ) => {
    if (props.menuItems?.length) {
      payload.push('<div data-testid="action-config"><button>Actions</button>');
      if (props.primary) payload.push(`<button>${props.primary.label}</button>`);
      for (const item of props.menuItems) {
        payload.push(`<button>${item.label}</button>`);
      }
    } else if (props.primary) {
      payload.push(`<div data-testid="action-config"><button>${props.primary.label}</button>`);
    }
    for (const item of props.fixedActions ?? []) {
      payload.push(`<button data-fixed-action>${item.label}</button>`);
    }
    payload.push('</div>');
  },
}));

vi.mock('#lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => ({
    sessions: new Map(),
    onEvent: vi.fn(() => () => {}),
  }),
}));

vi.mock('svelte-sonner', () => ({
  toast: {
    success: vi.fn(),
    error: vi.fn(),
  },
}));

function makePrStatus(overrides: Partial<PrStatusRow> = {}): PrStatusRow {
  return {
    id: 1,
    pr_url: 'https://github.com/example/repo/pull/42',
    owner: 'example',
    repo: 'repo',
    pr_number: 42,
    author: 'alice',
    title: 'Add feature',
    state: 'open',
    draft: 0,
    mergeable: 'MERGEABLE',
    head_sha: 'abc123',
    base_branch: 'main',
    head_branch: 'feature/link-pr',
    requested_reviewers: null,
    review_decision: null,
    check_rollup_state: 'success',
    merged_at: null,
    additions: null,
    deletions: null,
    changed_files: null,
    pr_updated_at: null,
    latest_commit_pushed_at: null,
    last_fetched_at: '2026-03-18T10:00:00.000Z',
    created_at: '2026-03-18T10:00:00.000Z',
    updated_at: '2026-03-18T10:00:00.000Z',
    ...overrides,
  };
}

function makePrStatusDetail(
  overrides: Partial<PrStatusRow> = {}
): PrStatusDetailWithRequiredChecks {
  return {
    status: makePrStatus(overrides),
    requiredCheckNames: [],
    checks: [],
    reviews: [],
    reviewRequests: [],
    labels: [],
    reviewThreads: [],
  };
}

function makePlanDetail(overrides: Partial<PlanDetail> = {}): PlanDetail {
  const tasks = overrides.tasks ?? [];
  const simple = overrides.simple ?? false;
  const planGeneratedAt = overrides.planGeneratedAt ?? null;
  const planned = overrides.planned ?? Boolean(planGeneratedAt || tasks.length > 0);
  return {
    uuid: 'plan-1',
    projectId: 123,
    planId: 1,
    title: 'Linked PR plan',
    goal: 'Show the PR route link',
    details: null,
    status: 'in_progress',
    displayStatus: 'in_progress',
    priority: 'medium',
    branch: 'feature/link-pr',
    parentUuid: null,
    epic: false,
    simple,
    planGeneratedAt,
    planned,
    runnable: overrides.runnable ?? (planned || simple),
    createdAt: '2026-03-18T10:00:00.000Z',
    updatedAt: '2026-03-18T10:00:00.000Z',
    pullRequests: [],
    invalidPrUrls: [],
    issues: [],
    prSummaryStatus: 'none',
    hasPlanPrLinks: false,
    docsUpdatedAt: null,
    lessonsAppliedAt: null,
    canUpdateDocs: false,
    tags: [],
    dependencyUuids: [],
    depsFullyResolved: true,
    tasks,
    taskCounts: { done: 0, total: 0 },
    reviewIssueCount: 0,
    note: null,
    dependencies: [],
    dependents: [],
    siblings: [],
    siblingGroup: [],
    children: [],
    childExternalDependencyStatuses: {},
    activeWorkspaces: [],
    parent: null,
    linkedIssueUrls: [],
    basePlan: null,
    effectiveBaseBranch: null,
    effectiveBaseBranchSource: null,
    effectiveBasePlan: null,
    prStatuses: [makePrStatusDetail()],
    reviewIssues: undefined,
    artifacts: [],
    ...overrides,
  };
}

function makeReview(overrides: Partial<ReviewWithIssueCounts> = {}): ReviewWithIssueCounts {
  return {
    id: 101,
    project_id: 123,
    pr_status_id: null,
    pr_url: null,
    branch: null,
    base_branch: 'main',
    reviewed_sha: 'abc123',
    review_guide: '# Review guide',
    status: 'complete',
    error_message: null,
    created_at: '2026-03-18T10:00:00.000Z',
    updated_at: '2026-03-18T10:00:00.000Z',
    plan_uuid: 'plan-1',
    issue_count: 3,
    unresolved_count: 1,
    ...overrides,
  };
}

function getButtonLabels(body: string): string[] {
  return [...body.matchAll(/<button\b[^>]*>([\s\S]*?)<\/button>/g)].map(([, content]) =>
    (content ?? '')
      .replace(/<!--.*?-->/gs, '')
      .replace(/<[^>]+>/g, '')
      .replace(/\s+/g, ' ')
      .trim()
  );
}

describe('PlanDetail', () => {
  test('shows branch and PR context when the plan is linked to a known PR', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({ effectiveBaseBranch: 'main', effectiveBaseBranchSource: 'plan' }),
        projectId: '123',
      },
    });

    expect(body).toContain('feature/link-pr');
    expect(body).toContain('main');
    expect(body).toContain('Linked PR plan');
  });

  test('links to the dedicated metadata edit route using the current route project id', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({ uuid: 'plan-edit-uuid' }),
        projectId: 'all',
      },
    });

    expect(body).toContain('href="/projects/all/plans/plan-edit-uuid/edit"');
    expect(body).toContain('aria-label="Edit plan metadata"');
  });

  test('shows artifact archive download button when active artifacts exist', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          uuid: 'plan-archive-uuid',
          artifacts: [
            {
              uuid: 'artifact-1',
              planUuid: 'plan-archive-uuid',
              projectUuid: 'project-uuid',
              filename: 'report.txt',
              mimeType: 'text/plain',
              size: 12,
              sha256: 'abc',
              message: null,
              storagePath: '/tmp/report.txt',
              deletedAt: null,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
              revision: 1,
              fileExists: true,
            },
          ],
        }),
        projectId: '123',
      },
    });

    expect(body).toContain('href="/api/plans/plan-archive-uuid/artifacts/archive"');
    expect(body).toContain('Download ZIP');
  });

  test('hides artifact archive download button when only deleted artifacts exist', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          uuid: 'plan-deleted-artifacts',
          artifacts: [
            {
              uuid: 'artifact-1',
              planUuid: 'plan-deleted-artifacts',
              projectUuid: 'project-uuid',
              filename: 'old.txt',
              mimeType: 'text/plain',
              size: 12,
              sha256: 'abc',
              message: null,
              storagePath: '/tmp/old.txt',
              deletedAt: '2026-01-01T00:00:00.000Z',
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
              revision: 1,
              fileExists: true,
            },
          ],
        }),
        projectId: '123',
      },
    });

    expect(body).not.toContain('/api/plans/plan-deleted-artifacts/artifacts/archive');
    expect(body).not.toContain('Download ZIP');
  });

  test('shows View proof button only when proof artifacts exist', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          uuid: 'plan-proof-uuid',
          artifacts: [
            {
              uuid: 'artifact-proof',
              planUuid: 'plan-proof-uuid',
              projectUuid: 'project-uuid',
              filename: 'screenshot.png',
              mimeType: 'image/png',
              size: 12,
              sha256: 'abc',
              message: 'tim-proof:run-1',
              storagePath: '/tmp/screenshot.png',
              deletedAt: null,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
              revision: 1,
              fileExists: true,
            },
          ],
        }),
        projectId: '123',
      },
    });

    expect(body).toContain('href="/projects/123/plans/plan-proof-uuid/artifacts"');
    expect(body).toContain('View proof');
  });

  test('hides View proof button when only non-proof artifacts exist', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          uuid: 'plan-noproof-uuid',
          artifacts: [
            {
              uuid: 'artifact-ref',
              planUuid: 'plan-noproof-uuid',
              projectUuid: 'project-uuid',
              filename: 'reference.txt',
              mimeType: 'text/plain',
              size: 12,
              sha256: 'abc',
              message: 'tim-reference:notes',
              storagePath: '/tmp/reference.txt',
              deletedAt: null,
              createdAt: '2026-01-01T00:00:00.000Z',
              updatedAt: '2026-01-01T00:00:00.000Z',
              revision: 1,
              fileExists: true,
            },
          ],
        }),
        projectId: '123',
      },
    });

    expect(body).not.toContain('View proof');
    expect(body).not.toContain('href="/projects/123/plans/plan-noproof-uuid/artifacts"');
  });

  test('does not repeat the parent in the depended-on-by section', () => {
    const parent = {
      uuid: 'parent-plan',
      projectId: 123,
      planId: 10,
      title: 'Parent plan',
      status: 'in_progress' as const,
      displayStatus: 'in_progress' as const,
      isResolved: false,
    };
    const otherDependent = {
      uuid: 'other-dependent',
      projectId: 123,
      planId: 11,
      title: 'Other dependent',
      status: 'pending' as const,
      displayStatus: 'pending' as const,
      isResolved: false,
    };

    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          parent,
          dependents: [parent, otherDependent],
        }),
        projectId: '123',
      },
    });

    expect(body).toContain('Parent Plan');
    expect(body).toContain('Parent plan');
    expect(body).toContain('Depended on by');
    expect(body).toContain('Other dependent');
    expect(body.match(/Parent plan/g)).toHaveLength(1);
  });

  test('keeps siblings out of dependency sections and annotates sibling relationships', () => {
    const baseSibling = {
      uuid: 'base-sibling',
      projectId: 123,
      planId: 20,
      title: 'Base sibling',
      status: 'needs_review' as const,
      displayStatus: 'needs_review' as const,
      isResolved: false,
    };
    const dependentSibling = {
      uuid: 'dependent-sibling',
      projectId: 123,
      planId: 21,
      title: 'Dependent sibling',
      status: 'pending' as const,
      displayStatus: 'pending' as const,
      isResolved: false,
    };
    const unrelatedSibling = {
      uuid: 'unrelated-sibling',
      projectId: 123,
      planId: 10,
      title: 'Unrelated sibling',
      status: 'blocked' as const,
      displayStatus: 'blocked' as const,
      isResolved: false,
    };
    const currentPlan = {
      uuid: 'plan-1',
      projectId: 123,
      planId: 1,
      title: 'Linked PR plan',
      status: 'in_progress' as const,
      displayStatus: 'in_progress' as const,
      isResolved: false,
    };

    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          dependencies: [baseSibling],
          dependents: [dependentSibling],
          siblings: [unrelatedSibling, dependentSibling, baseSibling],
          siblingGroup: [baseSibling, currentPlan, unrelatedSibling, dependentSibling],
          effectiveBasePlan: baseSibling,
        }),
        projectId: '123',
      },
    });

    expect(body).toContain('Sibling Plans');
    expect(body).toContain('Base sibling');
    expect(body).toContain('Dependent sibling');
    expect(body).toContain('Base Plan');
    expect(body).toContain('Depends on this');
    expect(body).toContain('bg-indigo-100');
    expect(body).toContain('text-indigo-700');
    expect(body).toContain('(this plan)');
    expect(body).toContain('aria-current="page"');
    // The list keeps the dependency order from the server.
    const siblingSection = body.slice(body.indexOf('Sibling Plans'));
    expect(siblingSection.indexOf('Base sibling')).toBeLessThan(
      siblingSection.indexOf('Linked PR plan')
    );
    expect(siblingSection.indexOf('Linked PR plan')).toBeLessThan(
      siblingSection.indexOf('Unrelated sibling')
    );
    expect(siblingSection.indexOf('Unrelated sibling')).toBeLessThan(
      siblingSection.indexOf('Dependent sibling')
    );
    expect(body).not.toContain('Depends On');
    expect(body).not.toContain('Depended on by');
  });

  test('crosses out and grays siblings in a terminal state', () => {
    const doneSibling = {
      uuid: 'done-sibling',
      projectId: 123,
      planId: 30,
      title: 'Done sibling',
      status: 'done' as const,
      displayStatus: 'done' as const,
      isResolved: true,
    };
    const pendingSibling = {
      uuid: 'pending-sibling',
      projectId: 123,
      planId: 31,
      title: 'Pending sibling',
      status: 'pending' as const,
      displayStatus: 'pending' as const,
      isResolved: false,
    };

    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          siblings: [doneSibling, pendingSibling],
          siblingGroup: [doneSibling, pendingSibling],
        }),
        projectId: '123',
      },
    });

    expect(body).toMatch(
      /<span class="text-muted-foreground line-through">\s*Done sibling\s*<\/span>/
    );
    expect(body).toMatch(/<span class="text-foreground">\s*Pending sibling\s*<\/span>/);
  });

  test('shows PR readiness badges for siblings and children', () => {
    const makeSummary = (
      uuid: string,
      planId: number,
      prReadiness: 'none' | 'draft' | 'ready' | 'merged'
    ) => ({
      uuid,
      projectId: 123,
      planId,
      title: uuid,
      status: 'pending' as const,
      displayStatus: 'pending' as const,
      isResolved: false,
      prReadiness,
    });
    const draftSibling = makeSummary('draft-sibling', 40, 'draft');
    const noPrSibling = makeSummary('no-pr-sibling', 41, 'none');
    const readyChild = makeSummary('ready-child', 42, 'ready');
    const mergedChild = makeSummary('merged-child', 43, 'merged');

    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          epic: true,
          siblings: [draftSibling, noPrSibling],
          siblingGroup: [draftSibling, noPrSibling],
          dependencies: [readyChild, mergedChild],
          children: [
            { ...readyChild, taskCount: 0, doneTaskCount: 0, dependencies: [] },
            { ...mergedChild, taskCount: 0, doneTaskCount: 0, dependencies: [] },
          ],
        }),
        projectId: '123',
      },
    });

    expect(body).toContain('PR draft');
    expect(body).toContain('PR ready');
    expect(body).toContain('PR merged');
    expect(body.match(/PR (draft|ready|merged)/g)).toHaveLength(3);
  });

  test('shows a Follow-up items section with the open count when the plan has items', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          tasks: [
            { id: 1, taskIndex: 0, title: 'Open follow-up', description: '', done: false },
            { id: 2, taskIndex: 1, title: 'Done follow-up', description: '', done: true },
          ],
          taskCounts: { done: 1, total: 2 },
        }),
        projectId: '123',
      },
    });

    expect(body).toMatch(/Follow-up items \(1 open\)/);
    expect(body).toContain('aria-label="Toggle follow-up items"');
    expect(body).toContain('Open follow-up');
    expect(body).toContain('Done follow-up');
    expect(body).not.toMatch(/>\s*Tasks\s*\(/);
    expect(body).not.toContain('Toggle tasks');
  });

  test('shows no Follow-up items section when the plan has no items', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({ tasks: [], taskCounts: { done: 0, total: 0 } }),
        projectId: '123',
      },
    });

    expect(body).not.toContain('Follow-up items (');
    expect(body).not.toContain('Toggle follow-up items');
  });

  test('shows Finish for an epic with no follow-up items outside needs_review', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          status: 'pending',
          displayStatus: 'pending',
          epic: true,
          tasks: [],
          taskCounts: { done: 0, total: 0 },
          canUpdateDocs: true,
        }),
        projectId: '123',
      },
    });

    expect(body).toContain('Finish');
    expect(body).not.toContain('<div data-testid="action-config"><button>Generate</button>');
  });

  test('shows Finish for an epic whose follow-up items are all done', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          status: 'in_progress',
          displayStatus: 'in_progress',
          epic: true,
          tasks: [{ id: 1, taskIndex: 0, title: 'Done item', description: '', done: true }],
          taskCounts: { done: 1, total: 1 },
          prStatuses: [],
        }),
        projectId: '123',
      },
    });

    expect(getButtonLabels(body)).toContain('Finish');
  });

  test('does not show Finish for an epic with an open follow-up item', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          status: 'in_progress',
          displayStatus: 'in_progress',
          epic: true,
          tasks: [
            { id: 1, taskIndex: 0, title: 'Done item', description: '', done: true },
            { id: 2, taskIndex: 1, title: 'Open item', description: '', done: false },
          ],
          taskCounts: { done: 1, total: 2 },
          prStatuses: [],
        }),
        projectId: '123',
      },
    });

    expect(getButtonLabels(body)).not.toContain('Finish');
  });

  test('does not show Finish or Update Docs for a needs_review plan with an open follow-up item', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          status: 'needs_review',
          displayStatus: 'needs_review',
          canUpdateDocs: true,
          tasks: [{ id: 2, taskIndex: 1, title: 'Open item', description: '', done: false }],
          taskCounts: { done: 0, total: 1 },
          prStatuses: [],
        }),
        projectId: '123',
      },
    });

    expect(getButtonLabels(body)).not.toContain('Finish');
    expect(getButtonLabels(body)).not.toContain('Update Docs');
  });

  test('shows Run Agent for an in_progress planned plan whose legacy tasks are all done', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          status: 'in_progress',
          displayStatus: 'in_progress',
          tasks: [{ id: 1, taskIndex: 0, title: 'Done item', description: '', done: true }],
          taskCounts: { done: 1, total: 1 },
          prStatuses: [],
        }),
        projectId: '123',
      },
    });

    expect(getButtonLabels(body)).toContain('Run Agent');
  });

  test('offers Queue Plan for pending planned plans regardless of task done counts', () => {
    const taskless = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          status: 'pending',
          displayStatus: 'ready',
          planGeneratedAt: '2026-12-21T10:00:00.000Z',
          tasks: [],
          taskCounts: { done: 0, total: 0 },
          prStatuses: [],
        }),
        projectId: '123',
        autoRunEnabled: true,
      },
    });
    const allDone = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          status: 'pending',
          displayStatus: 'ready',
          tasks: [{ id: 1, taskIndex: 0, title: 'Done item', description: '', done: true }],
          taskCounts: { done: 1, total: 1 },
          prStatuses: [],
        }),
        projectId: '123',
        autoRunEnabled: true,
      },
    });

    expect(getButtonLabels(taskless.body)).toContain('Queue Plan');
    expect(getButtonLabels(taskless.body)).toContain('Run Agent');
    expect(getButtonLabels(allDone.body)).toContain('Queue Plan');
  });

  test('offers Queue Plan for a plan that needs attention', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({ status: 'needs_attention', prStatuses: [] }),
        projectId: '123',
        autoRunEnabled: true,
      },
    });

    expect(getButtonLabels(body)).toContain('Queue Plan');
  });

  test('offers removal for queued plans even when automatic execution is disabled', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({ status: 'queued', displayStatus: 'queued', prStatuses: [] }),
        projectId: '123',
        autoRunEnabled: false,
      },
    });

    expect(getButtonLabels(body)).toContain('Remove from Queue');
    expect(getButtonLabels(body)).not.toContain('Queue Plan');
  });

  test('does not show Update Docs when needs_review but finish work already done', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          status: 'needs_review',
          displayStatus: 'needs_review',
          canUpdateDocs: false,
          docsUpdatedAt: '2026-03-18T10:00:00.000Z',
          lessonsAppliedAt: '2026-03-18T10:00:00.000Z',
        }),
        projectId: '123',
      },
    });

    // Should show "Finish" button (not "Update Docs") since finish work is done
    expect(body).toContain('Finish');
    expect(body).not.toContain('Update Docs');
  });

  test('shows Generate Proof in the action menu when proof is configured and plan is ready', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          status: 'needs_review',
          displayStatus: 'needs_review',
          canUpdateDocs: false,
        }),
        projectId: '123',
        proofConfigured: true,
      },
    });

    expect(body).toContain('Generate Proof');
  });

  test('shows Generate Proof for an epic only when a child plan is implemented', () => {
    const renderEpic = (childStatus: 'pending' | 'done'): string =>
      render(PlanDetailComponent, {
        props: {
          plan: makePlanDetail({
            status: 'in_progress',
            displayStatus: 'in_progress',
            epic: true,
            tasks: [],
            taskCounts: { done: 0, total: 0 },
            children: [
              {
                uuid: 'epic-child',
                projectId: 123,
                planId: 42,
                title: 'Epic child',
                status: childStatus,
                displayStatus: childStatus,
                isResolved: childStatus === 'done',
                prReadiness: 'none',
                taskCount: 0,
                doneTaskCount: 0,
                dependencies: [],
              },
            ],
          }),
          projectId: '123',
          proofConfigured: true,
        },
      }).body;

    expect(renderEpic('done')).toContain('Generate Proof');
    expect(renderEpic('pending')).not.toContain('Generate Proof');
  });

  test('hides Generate Proof when proof is not configured', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          status: 'needs_review',
          displayStatus: 'needs_review',
          canUpdateDocs: false,
        }),
        projectId: '123',
        proofConfigured: false,
      },
    });

    expect(body).not.toContain('Generate Proof');
  });

  test('shows Split PR when a ready plan has a linked pull request', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          status: 'needs_review',
          displayStatus: 'needs_review',
          canUpdateDocs: false,
        }),
        projectId: '123',
      },
    });

    expect(body).toContain('Split PR');
  });

  test('shows Run Agent and Generate for a taskless simple plan that is not planned', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          status: 'pending',
          displayStatus: 'pending',
          simple: true,
          tasks: [],
          taskCounts: { done: 0, total: 0 },
          prStatuses: [],
        }),
        projectId: '123',
      },
    });

    expect(getButtonLabels(body)).toContain('Run Agent');
    expect(getButtonLabels(body)).toContain('Generate');
  });

  test('shows Run Agent without Generate for a planned taskless plan', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          status: 'pending',
          displayStatus: 'ready',
          planGeneratedAt: '2026-12-21T10:00:00.000Z',
          tasks: [],
          taskCounts: { done: 0, total: 0 },
          prStatuses: [],
        }),
        projectId: '123',
      },
    });

    expect(getButtonLabels(body)).toContain('Run Agent');
    expect(getButtonLabels(body)).not.toContain('Generate');
  });

  test('shows Re-plan in the action menu for a planned pending plan', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          status: 'pending',
          displayStatus: 'ready',
          planGeneratedAt: '2026-12-21T10:00:00.000Z',
          tasks: [],
          taskCounts: { done: 0, total: 0 },
          prStatuses: [],
        }),
        projectId: '123',
      },
    });

    // Menu items render without the data-fixed-action attribute.
    expect(body).toContain('<button>Re-plan</button>');
    expect(getButtonLabels(body)).toContain('Run Agent');
  });

  test('does not show Re-plan for a stub plan or a done plan', () => {
    const renderPlan = (overrides: Partial<PlanDetail>): string =>
      render(PlanDetailComponent, {
        props: {
          plan: makePlanDetail({
            tasks: [],
            taskCounts: { done: 0, total: 0 },
            prStatuses: [],
            ...overrides,
          }),
          projectId: '123',
        },
      }).body;

    const stubBody = renderPlan({
      status: 'pending',
      displayStatus: 'pending',
      planned: false,
      runnable: false,
      simple: false,
    });
    expect(getButtonLabels(stubBody)).not.toContain('Re-plan');
    expect(getButtonLabels(stubBody)).toContain('Generate');

    const doneBody = renderPlan({
      status: 'done',
      displayStatus: 'done',
      planGeneratedAt: '2026-12-21T10:00:00.000Z',
    });
    expect(getButtonLabels(doneBody)).not.toContain('Re-plan');
    expect(getButtonLabels(doneBody)).not.toContain('Generate');
  });

  test('shows only Generate for a taskless stub plan', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          status: 'pending',
          displayStatus: 'pending',
          planned: false,
          runnable: false,
          simple: false,
          tasks: [],
          taskCounts: { done: 0, total: 0 },
          prStatuses: [],
        }),
        projectId: '123',
      },
    });

    expect(getButtonLabels(body)).toContain('Generate');
    expect(getButtonLabels(body)).not.toContain('Run Agent');
  });

  test('shows Run Agent as its own button for a simple plan with incomplete tasks', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          status: 'in_progress',
          displayStatus: 'in_progress',
          simple: true,
          tasks: [
            {
              id: 1,
              taskIndex: 0,
              title: 'Implement the change',
              description: '',
              done: false,
            },
          ],
          taskCounts: { done: 0, total: 1 },
          prStatuses: [],
        }),
        projectId: '123',
      },
    });

    expect(body).toContain('Run Agent');
    expect(body).not.toContain('<div data-testid="action-config"><button>Generate</button>');
  });

  test('shows Generate without Run Agent for a taskless non-simple plan', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          status: 'in_progress',
          displayStatus: 'in_progress',
          simple: false,
          tasks: [],
          taskCounts: { done: 0, total: 0 },
          prStatuses: [],
        }),
        projectId: '123',
      },
    });

    // Taskless non-simple plans must be generated before an agent can run.
    expect(body).not.toContain('Run Agent');
    expect(body).toContain('Generate');
    expect(body).toContain('Autoreview');
    expect(body).toContain('Shell');
  });

  test('hides Autoreview for a pending taskless non-simple plan and surfaces Generate', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          status: 'pending',
          displayStatus: 'pending',
          simple: false,
          tasks: [],
          taskCounts: { done: 0, total: 0 },
          prStatuses: [],
        }),
        projectId: '123',
      },
    });

    expect(body).not.toContain('Run Agent');
    expect(body).toContain('Generate');
    expect(body).toContain('Shell');
    // Pending plans have no work to review yet, so Autoreview is hidden.
    expect(body).not.toContain('Autoreview');
  });

  test('shows note content when plan has a note', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          note: 'Internal note for this plan',
        }),
        projectId: '123',
      },
    });

    expect(body).toContain('Note');
    expect(body).toContain('Internal note for this plan');
  });

  test('shows a link to open each linked issue', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          linkedIssueUrls: ['https://linear.app/team/issue/ABC-12/some-title'],
        }),
        projectId: '123',
      },
    });

    expect(body).toContain('href="https://linear.app/team/issue/ABC-12/some-title"');
    expect(body).toContain('View ABC-12');
  });

  test('shows no issue link when the plan has no linked issues', () => {
    const { body } = render(PlanDetailComponent, {
      props: { plan: makePlanDetail(), projectId: '123' },
    });

    expect(body).not.toContain('Open the linked issue');
    expect(body).not.toContain('View Issue');
  });

  test('shows PR section when plan has explicit PR URLs', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          pullRequests: ['https://github.com/example/repo/pull/42'],
          invalidPrUrls: [],
        }),
        projectId: '123',
      },
    });

    expect(body).toContain('Linked PR plan');
  });

  test('shows PR section when plan has invalid PR URLs', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          pullRequests: [],
          invalidPrUrls: ['not-a-url', 'owner/repo#123'],
        }),
        projectId: '123',
      },
    });

    expect(body).toContain('Linked PR plan');
  });

  test('shows PR section when plan has auto-linked PRs (via prStatuses)', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          pullRequests: [],
          invalidPrUrls: [],
          prStatuses: [makePrStatusDetail()],
        }),
        projectId: '123',
      },
    });

    expect(body).toContain('Linked PR plan');
  });

  test('sorts dependencies by plan number', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          dependencies: [
            {
              uuid: 'dep-30',
              projectId: 123,
              planId: 30,
              title: 'Plan thirty',
              status: 'in_progress',
              displayStatus: 'in_progress',
              isResolved: false,
            },
            {
              uuid: 'dep-10',
              projectId: 123,
              planId: 10,
              title: 'Plan ten',
              status: 'pending',
              displayStatus: 'pending',
              isResolved: false,
            },
            {
              uuid: 'dep-20',
              projectId: 123,
              planId: 20,
              title: 'Plan twenty',
              status: 'done',
              displayStatus: 'done',
              isResolved: true,
            },
          ],
        }),
        projectId: '123',
      },
    });

    const dep10 = body.indexOf('href="/projects/123/plans/dep-10"');
    const dep20 = body.indexOf('href="/projects/123/plans/dep-20"');
    const dep30 = body.indexOf('href="/projects/123/plans/dep-30"');

    expect(dep10).toBeGreaterThanOrEqual(0);
    expect(dep20).toBeGreaterThanOrEqual(0);
    expect(dep30).toBeGreaterThanOrEqual(0);
    expect(dep10).toBeLessThan(dep20);
    expect(dep20).toBeLessThan(dep30);
  });

  test('does not show PR section when plan has no PR data', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          pullRequests: [],
          invalidPrUrls: [],
          prStatuses: [],
        }),
        projectId: '123',
      },
    });

    expect(body).not.toContain('PrStatusSection');
  });

  test('shows bulk add follow-ups action when plan has saved review issues', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          reviewIssues: [
            {
              severity: 'major',
              category: 'bug',
              content: 'Fix persisted review feedback',
            },
          ],
        }),
        projectId: '123',
      },
    });

    expect(body).toMatch(/Review Issues \(1 open, 0 non-blocking,\s+0 rejected\)/);
    expect(body).toContain('Add all as follow-ups');
    expect(body).toContain('aria-label="Add all review issues as follow-up items"');
    expect(body).toContain('→ Follow-up');
    expect(body).toContain('aria-label="Convert to follow-up item"');
    expect(body).not.toContain('Add all as tasks');
    expect(body).not.toContain('→ Task');
  });

  test('clearly marks rejected saved review issues with their reason', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          reviewIssues: [
            {
              severity: 'major',
              category: 'bug',
              content: 'This finding is intentional',
              rejected: true,
              rejectedReason: 'Required for compatibility with the external API.',
            },
          ],
        }),
        projectId: '123',
      },
    });

    expect(body).toMatch(/Review Issues \(0 open, 0 non-blocking,\s+1 rejected\)/);
    expect(body).toContain('Rejected');
    expect(body).toContain('Rejection reason:');
    expect(body).toContain('Required for compatibility with the external API.');
  });

  test('shows non-blocking saved review issues separately from rejected issues', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          reviewIssues: [
            {
              severity: 'minor',
              category: 'style',
              content: 'Use the shared helper.',
              state: 'non-blocking',
              rejectedReason: 'Useful cleanup, but it does not block this plan.',
            },
          ],
        }),
        projectId: '123',
      },
    });

    expect(body).toMatch(/Review Issues \(0 open, 1 non-blocking,\s+0 rejected\)/);
    expect(body).toContain('Non-blocking');
    expect(body).toContain('Non-blocking reason:');
  });

  test('shows the rejected issue filter disabled by default', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          reviewIssues: [
            {
              severity: 'major',
              category: 'bug',
              content: 'Open finding',
            },
            {
              severity: 'minor',
              category: 'style',
              content: 'Rejected finding',
              rejected: true,
            },
          ],
        }),
        projectId: '123',
      },
    });

    expect(body).toMatch(/Review Issues \(1 open, 0 non-blocking,\s+1 rejected\)/);
    expect(body).toContain('Hide dispositioned');
    expect(body).toContain('Open finding');
    expect(body).toContain('Rejected finding');
    expect(body).not.toMatch(/id="hide-rejected-review-issues"[^>]*checked/);
  });

  test('shows Run children panel when the only eligible child is externally blocked', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail({
          epic: true,
          children: [
            {
              uuid: 'child-1',
              planId: 101,
              title: 'Blocked child',
              status: 'pending',
              displayStatus: 'blocked',
              taskCount: 2,
              doneTaskCount: 0,
              planned: true,
              simple: false,
              dependencies: ['external-1'],
              parentUuid: 'plan-1',
            },
          ],
          childExternalDependencyStatuses: {
            'external-1': {
              status: 'in_progress',
              planId: 99,
              title: 'External predecessor',
            },
          },
          prStatuses: [],
        }),
        projectId: '123',
      },
    });

    expect(body).toContain('Run children');
    expect(body).toContain('Blocked child');
    expect(body).toContain('Blocked by external dependency: #99 External predecessor');
    const checkboxMatch = body.match(/<input[^>]*aria-label="Select plan #101"[^>]*>/);
    expect(checkboxMatch?.[0]).toContain('disabled');
  });

  test('disables review guide generation buttons while a review is in progress', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail(),
        reviews: [makeReview({ status: 'in_progress' })],
        projectId: '123',
      },
    });

    expect(body).toMatch(/<button[^>]*disabled[^>]*>\s*Generate Full Guide\s*<\/button>/);
    expect(body).toMatch(/<button[^>]*disabled[^>]*>\s*Generate Guide Only\s*<\/button>/);
  });

  test('shows an empty state when the plan has no review guides', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail(),
        reviews: [],
        projectId: '123',
      },
    });

    expect(body).toContain('Review Guides');
    expect(body).toContain('No review guides yet.');
  });

  test('renders review guide history with status badges and viewer links', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail(),
        reviews: [
          makeReview({ id: 201, status: 'complete', issue_count: 5, unresolved_count: 2 }),
          makeReview({ id: 202, status: 'error', issue_count: 0, unresolved_count: 0 }),
          makeReview({ id: 203, status: 'pending', issue_count: 0, unresolved_count: 0 }),
        ],
        projectId: '123',
      },
    });

    expect(body).toContain('href="/projects/123/plans/plan-1/reviews/201"');
    expect(body).toContain('href="/projects/123/plans/plan-1/reviews/202"');
    expect(body).toContain('href="/projects/123/plans/plan-1/reviews/203"');
    expect(body).toContain('Complete');
    expect(body).toContain('Error');
    expect(body).toContain('Pending');
    expect(body).toContain('2/5 open');
    expect(body).not.toContain('No review guides yet.');
  });

  test('links PR-backed review guides to the PR review route', () => {
    const { body } = render(PlanDetailComponent, {
      props: {
        plan: makePlanDetail(),
        reviews: [
          makeReview({
            id: 204,
            pr_url: 'https://github.com/example/repo/pull/42',
            plan_uuid: null,
          }),
        ],
        projectId: '123',
      },
    });

    expect(body).toContain('href="/projects/123/prs/42/reviews/204"');
  });
});
