import { describe, expect, test, vi, type Mock } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';

import type { ComponentProps } from 'svelte';
import type { PlanDetail } from '#lib/server/db_queries.js';
import type { PrStatusRow } from '$tim/db/pr_status.js';
import type { PrStatusDetailWithRequiredChecks } from '#lib/server/required_check_rollup.js';
import { refreshAll } from '$app/navigation';
import { updatePlanMetadata } from '#lib/remote/plan_metadata.remote.js';
import { convertAllReviewIssuesToTasks } from '#lib/remote/review_issue_actions.remote.js';
import { startGenerate, startMerge } from '#lib/remote/plan_actions.remote.js';
import PlanDetailComponent from './PlanDetail.svelte';

vi.mock(
  '#lib/remote/launch_state.remote.js',
  () => import('#lib/test-utils/launch_state_mock.svelte.js')
);
vi.mock('$app/navigation', () => ({
  afterNavigate: vi.fn(),
  goto: vi.fn(),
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
  startUploadArtifacts: vi.fn(),
  finishPlanQuick: vi.fn(),
}));

vi.mock('#lib/remote/review_issue_actions.remote.js', () => ({
  removeReviewIssue: vi.fn(),
  convertReviewIssueToTask: vi.fn(),
  convertAllReviewIssuesToTasks: vi.fn(),
  clearReviewIssues: vi.fn(),
}));

vi.mock('#lib/remote/plan_metadata.remote.js', () => ({
  updatePlanMetadata: vi.fn(),
  queuePlanForAutoRun: vi.fn(),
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
    title: 'Action selection plan',
    goal: 'Verify plan action selection',
    details: null,
    status: 'pending',
    displayStatus: 'pending',
    priority: 'medium',
    branch: 'feature/simple-plan',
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
    linkedIssueUrls: [],
    prSummaryStatus: 'none',
    hasPlanPrLinks: false,
    docsUpdatedAt: null,
    lessonsAppliedAt: null,
    canUpdateDocs: false,
    tags: [],
    dependencyUuids: [],
    note: null,
    tasks,
    taskCounts: { done: 0, total: 0 },
    reviewIssueCount: 0,
    dependencies: [],
    dependents: [],
    siblings: [],
    siblingGroup: [],
    children: [],
    basePlan: null,
    effectiveBasePlan: null,
    effectiveBaseBranch: null,
    effectiveBaseBranchSource: null,
    childExternalDependencyStatuses: {},
    activeWorkspaces: [],
    parent: null,
    prStatuses: [makePrStatusDetail()],
    reviewIssues: undefined,
    artifacts: [],
    ...overrides,
  };
}

function makeArtifact(deletedAt: string | null): PlanDetail['artifacts'][number] {
  return {
    uuid: `artifact-${deletedAt ?? 'active'}`,
    planUuid: 'plan-1',
    projectUuid: 'project-1',
    filename: 'screenshot.png',
    mimeType: 'image/png',
    size: 1024,
    sha256: 'abc123',
    message: null,
    storagePath: '/tmp/screenshot.png',
    deletedAt,
    createdAt: '2026-03-18T10:00:00.000Z',
    updatedAt: '2026-03-18T10:00:00.000Z',
    revision: 1,
    fileExists: true,
  };
}

function renderPlan(
  plan: PlanDetail,
  props: Partial<ComponentProps<typeof PlanDetailComponent>> = {}
) {
  return render(PlanDetailComponent, {
    props: {
      plan,
      projectId: '123',
      ...props,
    },
  });
}

describe('PlanDetail action selection', () => {
  test('adds all saved review issues as follow-up items', async () => {
    (convertAllReviewIssuesToTasks as Mock).mockResolvedValueOnce(undefined);

    renderPlan(
      makePlanDetail({
        reviewIssues: [
          {
            severity: 'major',
            category: 'bug',
            content: 'Fix persisted review feedback',
          },
        ],
        prStatuses: [],
      })
    );

    await page.getByRole('button', { name: 'Add all review issues as follow-up items' }).click();

    await vi.waitFor(() => {
      expect(convertAllReviewIssuesToTasks).toHaveBeenCalledWith({ planUuid: 'plan-1' });
      expect(refreshAll).toHaveBeenCalled();
    });
  });

  test('hides rejected saved review issues when the filter is enabled', async () => {
    renderPlan(
      makePlanDetail({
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
        prStatuses: [],
      })
    );

    const hideRejected = page.getByLabelText('Hide dispositioned');
    await expect.element(hideRejected).not.toBeChecked();
    await expect.element(page.getByText('Open finding')).toBeInTheDocument();
    await expect.element(page.getByText('Rejected finding')).toBeInTheDocument();

    await hideRejected.click();

    await expect.element(page.getByText('Open finding')).toBeInTheDocument();
    await expect.element(page.getByText('Rejected finding')).not.toBeInTheDocument();
  });

  test('does not show the dispositioned empty state when no dispositioned issues exist', async () => {
    renderPlan(
      makePlanDetail({
        reviewIssues: [
          {
            severity: 'major',
            category: 'bug',
            content: 'Open finding',
          },
        ],
        prStatuses: [],
      })
    );

    await page.getByLabelText('Hide dispositioned').click();

    await expect
      .element(
        page.getByText(
          'All saved review issues have a disposition. Turn off “Hide dispositioned” to show them.'
        )
      )
      .not.toBeInTheDocument();
  });

  test.each([
    { status: 'needs_review', displayStatus: 'needs_review', canUpdateDocs: false },
    { status: 'needs_review', displayStatus: 'needs_review', canUpdateDocs: true },
    { status: 'done', displayStatus: 'recently_done', canUpdateDocs: false },
  ] as const)(
    'starts a merge for a trunk-based plan: $displayStatus, canUpdateDocs $canUpdateDocs',
    async (overrides) => {
      (startMerge as unknown as Mock).mockReset();
      (startMerge as unknown as Mock).mockResolvedValueOnce({ status: 'started', planId: 1 });
      renderPlan(makePlanDetail({ ...overrides, prStatuses: [] }), {
        developmentWorkflow: 'trunk-based',
      });

      await page.getByRole('button', { name: 'Actions' }).click();
      await page.getByRole('menuitem', { name: 'Merge to Main' }).click();

      await vi.waitFor(() => {
        expect(startMerge).toHaveBeenCalledWith({ planUuid: 'plan-1' });
      });
      await expect.element(page.getByText('Starting Merge…')).toBeInTheDocument();
    }
  );

  function makeChild(planId: number, status: string): PlanDetail['children'][number] {
    return {
      uuid: `child-${planId}`,
      planId,
      title: `Child ${planId}`,
      status: status as PlanDetail['children'][number]['status'],
      displayStatus: status as PlanDetail['children'][number]['status'],
      taskCount: 0,
      doneTaskCount: 0,
      dependencies: [],
    };
  }

  test('starts a merge of all child plans for an epic whose child plans are complete', async () => {
    (startMerge as unknown as Mock).mockReset();
    (startMerge as unknown as Mock).mockResolvedValueOnce({ status: 'started', planId: 1 });
    renderPlan(
      makePlanDetail({
        epic: true,
        status: 'in_progress',
        displayStatus: 'in_progress',
        prStatuses: [],
        children: [makeChild(2, 'done'), makeChild(3, 'needs_review'), makeChild(4, 'cancelled')],
      }),
      { developmentWorkflow: 'trunk-based' }
    );

    await page.getByRole('button', { name: 'Actions' }).click();
    await page.getByRole('menuitem', { name: 'Merge All to Main' }).click();

    await vi.waitFor(() => {
      expect(startMerge).toHaveBeenCalledWith({ planUuid: 'plan-1' });
    });
  });

  test.each([
    { name: 'pr-based projects', workflow: 'pr-based', overrides: {} },
    { name: 'epics without child plans', workflow: 'trunk-based', overrides: { epic: true } },
    {
      name: 'epics with an incomplete child plan',
      workflow: 'trunk-based',
      overrides: { epic: true, children: [makeChild(2, 'done'), makeChild(3, 'in_progress')] },
    },
  ] as const)('hides Merge to Main for $name', async ({ workflow, overrides }) => {
    renderPlan(
      makePlanDetail({
        status: 'needs_review',
        displayStatus: 'needs_review',
        prStatuses: [],
        ...overrides,
      }),
      { developmentWorkflow: workflow }
    );

    await page.getByRole('button', { name: 'Actions' }).click();
    await expect.element(page.getByRole('menuitem', { name: 'Rebase' })).toBeInTheDocument();
    await expect
      .element(page.getByRole('menuitem', { name: /^Merge (All )?to Main$/ }))
      .not.toBeInTheDocument();
  });

  test('shows Run Agent and Generate for a taskless simple plan that is not planned', async () => {
    renderPlan(
      makePlanDetail({
        simple: true,
        tasks: [],
        taskCounts: { done: 0, total: 0 },
        prStatuses: [],
      })
    );

    await expect.element(page.getByRole('button', { name: 'Run Agent' })).toBeInTheDocument();
    await expect
      .element(page.getByRole('button', { name: 'Generate', exact: true }))
      .toBeInTheDocument();
  });

  test('shows Run Agent without Generate for a planned taskless plan', async () => {
    renderPlan(
      makePlanDetail({
        planGeneratedAt: '2026-12-21T10:00:00.000Z',
        tasks: [],
        taskCounts: { done: 0, total: 0 },
        prStatuses: [],
      })
    );

    await expect.element(page.getByRole('button', { name: 'Run Agent' })).toBeInTheDocument();
    await expect
      .element(page.getByRole('button', { name: 'Generate', exact: true }))
      .not.toBeInTheDocument();
  });

  test('Re-plan in the actions menu starts generate for a planned plan', async () => {
    (startGenerate as Mock).mockResolvedValueOnce({ status: 'started', planId: 1 });
    renderPlan(
      makePlanDetail({
        uuid: 'plan-replan',
        planGeneratedAt: '2026-12-21T10:00:00.000Z',
        tasks: [],
        taskCounts: { done: 0, total: 0 },
        prStatuses: [],
      })
    );

    await page.getByRole('button', { name: 'Actions', exact: true }).click();
    await page.getByRole('menuitem', { name: 'Re-plan', exact: true }).click();

    await vi.waitFor(() => {
      expect(startGenerate).toHaveBeenCalledWith({ planUuid: 'plan-replan' });
    });
  });

  test('shows only Generate for a taskless stub plan', async () => {
    renderPlan(
      makePlanDetail({
        planned: false,
        runnable: false,
        simple: false,
        tasks: [],
        taskCounts: { done: 0, total: 0 },
        prStatuses: [],
      })
    );

    await expect
      .element(page.getByRole('button', { name: 'Generate', exact: true }))
      .toBeInTheDocument();
    await expect.element(page.getByRole('button', { name: 'Run Agent' })).not.toBeInTheDocument();
  });

  test('shows Run Agent as its own button for a simple plan with incomplete tasks', async () => {
    renderPlan(
      makePlanDetail({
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
      })
    );

    await expect.element(page.getByRole('button', { name: 'Run Agent' })).toBeInTheDocument();
    await expect
      .element(page.getByRole('button', { name: 'Generate', exact: true }))
      .not.toBeInTheDocument();
  });

  test('shows Chat outside the actions menu', async () => {
    renderPlan(
      makePlanDetail({
        status: 'needs_review',
        displayStatus: 'needs_review',
        canUpdateDocs: false,
        prStatuses: [],
      })
    );

    await expect
      .element(page.getByRole('button', { name: 'Chat', exact: true }))
      .toBeInTheDocument();
    await page.getByRole('button', { name: 'Actions', exact: true }).click();
    await expect
      .element(page.getByRole('menuitem', { name: 'Chat', exact: true }))
      .not.toBeInTheDocument();
  });

  test('shows only Generate (no Run Agent) for a taskless non-simple plan', async () => {
    const screen = renderPlan(
      makePlanDetail({
        status: 'in_progress',
        displayStatus: 'in_progress',
        simple: false,
        tasks: [],
        taskCounts: { done: 0, total: 0 },
        prStatuses: [],
      })
    );

    await expect
      .element(page.getByRole('button', { name: 'Actions', exact: true }))
      .toBeInTheDocument();
    // Generate is a standalone button; Run Agent is not offered for taskless non-simple plans.
    await expect
      .element(page.getByRole('button', { name: 'Generate', exact: true }))
      .toBeInTheDocument();
    await expect
      .element(page.getByRole('button', { name: 'Run Agent', exact: true }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole('button', { name: 'Autoreview', exact: true }))
      .toBeInTheDocument();
    await expect
      .element(page.getByRole('button', { name: 'Shell', exact: true }))
      .toBeInTheDocument();
    await screen.getByRole('button', { name: 'Actions', exact: true }).click();
    // Run Agent and Generate are not in the dropdown either.
    await expect.element(page.getByRole('menuitem', { name: 'Run Agent' })).not.toBeInTheDocument();
    await expect.element(page.getByRole('menuitem', { name: 'Generate' })).not.toBeInTheDocument();
  });

  test('hides Autoreview for a pending plan', async () => {
    renderPlan(
      makePlanDetail({
        status: 'pending',
        displayStatus: 'pending',
        simple: false,
        tasks: [],
        taskCounts: { done: 0, total: 0 },
        prStatuses: [],
      })
    );

    // Taskless non-simple plans only offer Generate, not Run Agent.
    await expect
      .element(page.getByRole('button', { name: 'Run Agent', exact: true }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole('button', { name: 'Generate', exact: true }))
      .toBeInTheDocument();
    // Pending plans have no work to review yet, so Autoreview is hidden.
    await expect
      .element(page.getByRole('button', { name: 'Autoreview', exact: true }))
      .not.toBeInTheDocument();
  });

  test('shows upload artifacts action when media host, artifacts, and linked PR are present', async () => {
    const screen = renderPlan(
      makePlanDetail({
        artifacts: [makeArtifact(null)],
        pullRequests: ['https://github.com/example/repo/pull/42'],
        prStatuses: [makePrStatusDetail()],
      }),
      { mediaHostConfigured: true }
    );

    await screen.getByRole('button', { name: 'Actions', exact: true }).click();

    await expect
      .element(page.getByRole('menuitem', { name: 'Upload artifacts to PR' }))
      .toBeInTheDocument();
  });

  test('hides upload artifacts action when media host is not configured', async () => {
    renderPlan(
      makePlanDetail({
        artifacts: [makeArtifact(null)],
        pullRequests: ['https://github.com/example/repo/pull/42'],
        prStatuses: [makePrStatusDetail()],
      }),
      { mediaHostConfigured: false }
    );

    await expect
      .element(page.getByRole('menuitem', { name: 'Upload artifacts to PR' }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole('button', { name: 'Upload artifacts to PR' }))
      .not.toBeInTheDocument();
  });

  test('hides upload artifacts action when no non-deleted artifacts are present', async () => {
    renderPlan(
      makePlanDetail({
        artifacts: [makeArtifact('2026-06-01T12:00:00.000Z')],
        pullRequests: ['https://github.com/example/repo/pull/42'],
        prStatuses: [makePrStatusDetail()],
      }),
      { mediaHostConfigured: true }
    );

    await expect
      .element(page.getByRole('menuitem', { name: 'Upload artifacts to PR' }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole('button', { name: 'Upload artifacts to PR' }))
      .not.toBeInTheDocument();
  });

  test('hides upload artifacts action when no PR is linked', async () => {
    renderPlan(
      makePlanDetail({
        artifacts: [makeArtifact(null)],
        pullRequests: [],
        prStatuses: [],
      }),
      { mediaHostConfigured: true }
    );

    await expect
      .element(page.getByRole('menuitem', { name: 'Upload artifacts to PR' }))
      .not.toBeInTheDocument();
    await expect
      .element(page.getByRole('button', { name: 'Upload artifacts to PR' }))
      .not.toBeInTheDocument();
  });
});

describe('PlanDetail note editor', () => {
  test('saves note changes inline through the metadata update command', async () => {
    (updatePlanMetadata as Mock).mockResolvedValueOnce({ planUuid: 'plan-1' });
    (refreshAll as Mock).mockResolvedValueOnce(undefined);

    renderPlan(
      makePlanDetail({
        note: 'Existing note',
        prStatuses: [],
      })
    );

    await page.getByRole('button', { name: 'Edit note' }).click();
    await page.getByLabelText('Plan note').fill('Updated note');
    await page.getByRole('button', { name: 'Save' }).click();

    await vi.waitFor(() => {
      expect(updatePlanMetadata).toHaveBeenCalledWith({
        projectId: 123,
        planUuid: 'plan-1',
        note: 'Updated note',
      });
    });
    await vi.waitFor(() => {
      expect(refreshAll).toHaveBeenCalled();
    });
  });

  test('submits note changes with command-enter from the textarea', async () => {
    (updatePlanMetadata as Mock).mockResolvedValueOnce({ planUuid: 'plan-1' });
    (refreshAll as Mock).mockResolvedValueOnce(undefined);

    renderPlan(
      makePlanDetail({
        note: 'Existing note',
        prStatuses: [],
      })
    );

    await page.getByRole('button', { name: 'Edit note' }).click();
    await page.getByLabelText('Plan note').fill('Keyboard note');
    const textarea = document.querySelector('[aria-label="Plan note"]') as HTMLTextAreaElement;
    textarea.dispatchEvent(
      new KeyboardEvent('keydown', {
        key: 'Enter',
        metaKey: true,
        bubbles: true,
        cancelable: true,
      })
    );

    await vi.waitFor(() => {
      expect(updatePlanMetadata).toHaveBeenCalledWith({
        projectId: 123,
        planUuid: 'plan-1',
        note: 'Keyboard note',
      });
    });
  });
});

describe('PlanDetail action navigation race', () => {
  test('does not show a started banner when a launched action resolves after switching plans', async () => {
    let resolveGenerate: (value: { status: 'started'; planId: number }) => void = () => {};
    (startGenerate as Mock).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveGenerate = resolve;
        })
    );

    const { rerender } = renderPlan(makePlanDetail({ uuid: 'plan-1', planId: 1 }));

    await page.getByRole('button', { name: 'Generate', exact: true }).click();

    await vi.waitFor(() => {
      expect(startGenerate).toHaveBeenCalledWith({ planUuid: 'plan-1' });
    });

    // Simulate navigating to a different plan while the generate action is still in flight.
    await rerender({ plan: makePlanDetail({ uuid: 'plan-2', planId: 2 }), projectId: '123' });

    // The previous plan's action now resolves; its banner must not appear on the new plan.
    resolveGenerate({ status: 'started', planId: 1 });

    await expect.element(page.getByText('Generate started')).not.toBeInTheDocument();
    // The new plan's Generate button stays enabled (controls are not stuck disabled).
    await expect
      .element(page.getByRole('button', { name: 'Generate', exact: true }))
      .not.toBeDisabled();
  });
});

describe('PlanDetail review deferral', () => {
  test.each([
    { status: 'needs_review', action: 'Defer review', next: 'review_deferred' },
    { status: 'review_deferred', action: 'Resume review', next: 'needs_review' },
  ] as const)('$action saves the new status', async ({ status, action, next }): Promise<void> => {
    vi.mocked(updatePlanMetadata).mockClear();
    vi.mocked(updatePlanMetadata).mockResolvedValueOnce({
      planUuid: 'plan-1',
      planId: 1,
      projectId: 123,
    });
    renderPlan(makePlanDetail({ status, displayStatus: status }));
    await page.getByRole('button', { name: 'Actions', exact: true }).click();
    await page.getByRole('menuitem', { name: action, exact: true }).click();
    expect(updatePlanMetadata).toHaveBeenCalledWith({
      projectId: 123,
      planUuid: 'plan-1',
      status: next,
    });
  });
});
