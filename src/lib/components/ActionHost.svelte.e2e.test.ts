// The host choice, the settings of the selected host, and the launch states of the action pages.

import { beforeEach, describe, expect, test, vi, type Mock } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { SvelteMap } from 'svelte/reactivity';
import { refreshAll } from '$app/navigation';

import { clearUncertainLaunch } from '#lib/remote/launch_state.remote.js';
import {
  startAutoreview,
  startChat,
  startProof,
  startShell,
} from '#lib/remote/plan_actions.remote.js';
import { startPrCiFix } from '#lib/remote/review_thread_actions.remote.js';
import type { ShepherdOpenPr } from '#lib/remote/project_prs.remote.js';
import type { PlanDetail } from '#lib/server/db_queries.js';
import { launchStateMock, mockHost } from '#lib/test-utils/launch_state_mock.svelte.js';
import type { ActionConfig } from '$tim/launch/action_config.js';
import PlanDetailComponent from './PlanDetail.svelte';
import ShepherdPrRow from './ShepherdPrRow.svelte';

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
vi.mock('#lib/remote/pr_shepherd.remote.js', () => ({
  addPrStackToShepherdBot: vi.fn(),
  markPrReadyForReview: vi.fn(),
  removePrStackFromShepherdBot: vi.fn(),
  rerunCancelledPrChecks: vi.fn(),
  prepareDraftPr: vi.fn(),
  retryPrDraftPreparation: vi.fn(),
  setPrShepherded: vi.fn(),
  updateShepherdedPrBranch: vi.fn(),
}));
vi.mock('#lib/remote/review_thread_actions.remote.js', () => ({
  startFixPrThreads: vi.fn(),
  startPrCiFix: vi.fn(),
  startPrRebase: vi.fn(),
}));
vi.mock('./PrStatusSection.svelte', () => ({ default: () => '' }));
vi.mock('./CopyButton.svelte', () => ({ default: () => '' }));
vi.mock('./PlanArtifactsList.svelte', () => ({ default: () => '' }));
vi.mock('./PlanArtifactUploader.svelte', () => ({ default: () => '' }));
vi.mock('#lib/stores/session_state.svelte.js', () => ({
  useSessionManager: () => sessionManager,
}));

const sessionCallbacks = new Set<(eventName: string) => void>();
const sessionManager = {
  sessions: new SvelteMap<string, unknown>(),
  sessionsByPlanUuid: new SvelteMap<string, unknown[]>(),
  hasActiveSessionForPr: () => ({ active: false }),
  onEvent: (callback: (eventName: string) => void): (() => void) => {
    sessionCallbacks.add(callback);
    return () => sessionCallbacks.delete(callback);
  },
};

function addSession(connectionId: string, launchRequestId: string): void {
  sessionManager.sessions.set(connectionId, {
    connectionId,
    status: 'active',
    sessionInfo: { command: 'shell', launchRequestId },
  });
  for (const callback of sessionCallbacks) callback('session:new');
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
    prStatuses: [],
    reviewIssues: undefined,
    artifacts: [],
    ...overrides,
  };
}

function twoHosts(mode: 'any' | 'default' | 'required' = 'default'): void {
  launchStateMock.options = {
    hosts: [
      mockHost('server', { name: 'Server', kind: 'server' }),
      mockHost('alpha'),
      mockHost('gone', {
        available: false,
        unavailableReason: 'Offline',
        projectAvailable: false,
      }),
    ],
    policy: mode === 'any' ? { mode } : { mode, hostId: 'alpha' },
    providers: [],
    preselected: { kind: 'host', hostId: mode === 'any' ? 'server' : 'alpha' },
    project: null,
  };
}

function config(overrides: Partial<ActionConfig> = {}): Partial<ActionConfig> {
  return { proofConfigured: false, ...overrides };
}

const hostSelect = page.getByRole('combobox', { name: 'Host' });
const shell = page.getByRole('button', { name: 'Shell', exact: true });
const autoreview = page.getByRole('button', { name: 'Autoreview', exact: true });
const clearButton = page.getByRole('button', { name: 'Clear launch' });
const actions = page.getByRole('button', { name: 'Actions' });
const proofItem = page.getByRole('menuitem', { name: 'Generate Proof' });

const started = (requestId: string) => ({
  status: 'started' as const,
  requestId,
  hostId: 'alpha',
  hostName: 'alpha',
  planId: 1,
});

const plan = (overrides: Partial<PlanDetail> = {}): PlanDetail =>
  makePlanDetail({ status: 'in_progress', displayStatus: 'in_progress', ...overrides });

function renderPlan(overrides: Partial<PlanDetail> = {}) {
  return render(PlanDetailComponent, { props: { plan: plan(overrides), projectId: '123' } });
}

beforeEach(() => {
  vi.clearAllMocks();
  launchStateMock.reset();
  sessionManager.sessions.clear();
  sessionCallbacks.clear();
  for (const start of [startShell, startAutoreview, startChat, startProof, startPrCiFix]) {
    (start as unknown as Mock).mockReset().mockResolvedValue(started('r1'));
  }
});

describe('the host selector of a page', () => {
  test('is not shown when the server is the only host', async () => {
    renderPlan();
    await expect.element(shell).toBeEnabled();
    await expect.element(hostSelect).not.toBeInTheDocument();
    await shell.click();
    expect(startShell).toHaveBeenCalledWith({ planUuid: 'plan-1' });
  });

  test('preselects the default host and does not allow an unavailable host', async () => {
    twoHosts();
    renderPlan();
    await expect.element(hostSelect).toHaveValue('alpha');
    await expect.element(page.getByRole('option', { name: 'gone — Offline' })).toBeDisabled();
    await expect.element(page.getByRole('option', { name: 'Server (server)' })).toBeEnabled();
  });

  test('cannot change a required host', async () => {
    twoHosts('required');
    renderPlan();
    await expect.element(hostSelect).toBeDisabled();
    await expect.element(page.getByText('This project requires host alpha.')).toBeVisible();
  });

  test('shows an unavailable preselected host with its reason, without a fallback', async () => {
    twoHosts();
    launchStateMock.options = {
      ...launchStateMock.options,
      preselected: { kind: 'host', hostId: 'gone' },
    };
    renderPlan();
    await expect.element(hostSelect).toHaveValue('gone');
    await expect.element(page.getByText('Host gone cannot be used: Offline')).toBeVisible();
    await expect.element(shell).toBeDisabled();
  });

  test('keeps the choice between two actions and shows the session of each start', async () => {
    twoHosts();
    renderPlan();
    await hostSelect.selectOptions('server');
    await shell.click();
    expect(startShell).toHaveBeenCalledWith({ planUuid: 'plan-1', hostId: 'server' });
    await expect.element(page.getByText('Starting Shell on host alpha…')).toBeVisible();
    addSession('c1', 'r1');
    await expect.element(page.getByText('Shell started on host alpha')).toBeVisible();
    await expect
      .element(page.getByRole('link', { name: 'View session' }))
      .toHaveAttribute('href', '/projects/123/sessions/c1');

    await autoreview.click();
    expect(startAutoreview).toHaveBeenCalledWith({ planUuid: 'plan-1', hostId: 'server' });
  });

  test.each([
    ['plan', { uuid: 'plan-2' }],
    ['project', { projectId: 456 }],
  ] as const)('resets the choice when the %s changes', async (_name, change) => {
    twoHosts();
    const { rerender } = renderPlan();
    await hostSelect.selectOptions('server');
    await expect.element(hostSelect).toHaveValue('server');

    await rerender({ plan: plan(change), projectId: '123' });
    await expect.element(hostSelect).toHaveValue('alpha');
    await shell.click();
    expect(startShell).toHaveBeenCalledWith({ planUuid: plan(change).uuid });
  });
});

describe('the settings of the selected host', () => {
  test('disable only the actions that depend on them while they load', async () => {
    twoHosts('any');
    launchStateMock.answers.set('alpha', { loading: true });
    renderPlan({ status: 'needs_review', displayStatus: 'needs_review' });
    await hostSelect.selectOptions('alpha');
    await expect.element(page.getByText('Loading the settings of host alpha…')).toBeVisible();
    await expect.element(shell).toBeEnabled();
    await actions.click();
    await expect
      .element(page.getByRole('menuitem', { name: 'Finish' }))
      .toHaveAttribute('data-disabled');
    await expect
      .element(page.getByRole('menuitem', { name: 'Review', exact: true }))
      .not.toHaveAttribute('data-disabled');
  });

  test('show an error with a retry when they do not load', async () => {
    twoHosts();
    launchStateMock.answers.set('alpha', { error: 'Bad config file' });
    renderPlan();
    await expect
      .element(page.getByText('Could not load the settings of host alpha: Bad config file'))
      .toBeVisible();
    await expect.element(page.getByRole('button', { name: 'Retry' })).toBeVisible();
    await expect.element(shell).toBeEnabled();
  });

  test('decide the actions, and a late answer of an earlier choice does nothing', async () => {
    twoHosts('any');
    launchStateMock.answers.set('alpha', { loading: true });
    launchStateMock.answers.set('server', { config: config() });
    renderPlan({ status: 'needs_review', displayStatus: 'needs_review' });
    await hostSelect.selectOptions('alpha');
    await hostSelect.selectOptions('server');
    launchStateMock.answers.set('alpha', { config: config({ proofConfigured: true }) });
    await actions.click();
    await expect.element(page.getByRole('menuitem', { name: 'Review', exact: true })).toBeVisible();
    await expect.element(proofItem).not.toBeInTheDocument();
  });

  test('show the proof action of a host that has proof', async () => {
    twoHosts();
    launchStateMock.answers.set('alpha', { config: config({ proofConfigured: true }) });
    renderPlan({ status: 'needs_review', displayStatus: 'needs_review' });
    await actions.click();
    await proofItem.click();
    expect(startProof).toHaveBeenCalledWith({ planUuid: 'plan-1' });
  });

  test('give the executor choices of a chat, which starts on the chosen host', async () => {
    twoHosts();
    launchStateMock.answers.set('server', {
      config: config({ chatExecutors: [{ executor: 'codex-cli', model: 'server-model' }] }),
    });
    renderPlan();
    await hostSelect.selectOptions('server');
    await page.getByRole('button', { name: 'Chat', exact: true }).click();
    await expect.element(page.getByText('Runs on host Server.')).toBeVisible();
    await page.getByRole('button', { name: 'server-model, Codex CLI' }).click();
    expect(startChat).toHaveBeenCalledWith(
      expect.objectContaining({ planUuid: 'plan-1', hostId: 'server', model: 'server-model' })
    );
  });
});

describe('the state of a launch', () => {
  beforeEach(() => twoHosts());

  test('shows the host while the request is open', async () => {
    (startShell as unknown as Mock).mockReturnValue(new Promise(() => {}));
    renderPlan();
    await shell.click();
    await expect.element(page.getByText('Starting Shell on host alpha…')).toBeVisible();
    await expect.element(autoreview).toBeDisabled();
  });

  test('shows an action that finished during startup and reads the data again', async () => {
    (startShell as unknown as Mock).mockResolvedValue({ ...started('r1'), earlyExit: true });
    renderPlan();
    await shell.click();
    await expect.element(page.getByText('Shell finished on host alpha.')).toBeVisible();
    expect(refreshAll).toHaveBeenCalled();
  });

  test('identifies the work that already runs', async () => {
    (startShell as unknown as Mock).mockImplementation(async () => {
      launchStateMock.conflicts.set('plan-1', {
        state: 'workspace_locked',
        hostId: 'alpha',
        hostName: 'alpha',
        command: 'agent',
        workspacePath: '/work/repo-2',
        connectionId: 'c9',
        message: 'Plan 1 is active in workspace /work/repo-2 on host alpha.',
      });
      return { status: 'already_running' };
    });
    renderPlan();
    await shell.click();
    await expect
      .element(page.getByText('Host: alpha · Command: agent · Workspace: /work/repo-2'))
      .toBeVisible();
    await expect
      .element(page.getByRole('link', { name: 'View session' }))
      .toHaveAttribute('href', '/projects/123/sessions/c9');
  });

  test('blocks the actions for an unknown outcome until the user clears it', async () => {
    (startShell as unknown as Mock).mockImplementation(async () => {
      launchStateMock.conflicts.set('plan-1', {
        state: 'unknown',
        hostId: 'alpha',
        hostName: 'alpha',
        command: 'shell',
        requestId: 'r2',
        message: 'The state of an earlier "shell" launch on host alpha is unknown.',
      });
      return { status: 'unknown', requestId: 'r2', hostName: 'alpha', message: 'No answer' };
    });
    (clearUncertainLaunch as unknown as Mock).mockImplementation(async () => {
      launchStateMock.conflicts.delete('plan-1');
      return { cleared: true };
    });
    renderPlan();
    await shell.click();
    await expect
      .element(page.getByText('The outcome of a "shell" launch on host alpha is unknown.'))
      .toBeVisible();
    await expect.element(shell).toBeDisabled();

    await clearButton.click();
    const dialog = page.getByRole('dialog');
    await expect.element(dialog).toHaveTextContent('The original process might still run');
    await expect.element(dialog).toHaveTextContent('duplicate or conflicting work');
    await expect.element(dialog).toHaveTextContent('Clearing does not stop a process');
    expect(clearUncertainLaunch).not.toHaveBeenCalled();
    await dialog.getByRole('button', { name: 'Clear launch' }).click();

    expect(clearUncertainLaunch).toHaveBeenCalledWith({ requestId: 'r2' });
    await expect.element(shell).toBeEnabled();
    expect(startShell).toHaveBeenCalledTimes(1);
  });

  test('shows an unknown launch when the page loads', async () => {
    launchStateMock.conflicts.set('plan-1', {
      state: 'unknown',
      hostId: 'alpha',
      hostName: 'alpha',
      command: 'agent',
      requestId: 'r3',
      message: 'Check the host.',
    });
    renderPlan();
    await expect.element(clearButton).toBeVisible();
    await expect.element(shell).toBeDisabled();
  });

  test('names the host in an error and retries with the same choice', async () => {
    (startShell as unknown as Mock).mockRejectedValueOnce(new Error('spawn failed'));
    renderPlan();
    await hostSelect.selectOptions('server');
    await shell.click();
    await expect.element(page.getByText('Host Server: spawn failed')).toBeVisible();
    await shell.click();
    expect((startShell as unknown as Mock).mock.calls).toEqual([
      [{ planUuid: 'plan-1', hostId: 'server' }],
      [{ planUuid: 'plan-1', hostId: 'server' }],
    ]);
  });

  test('lists the workspaces of other hosts that work on the plan', async () => {
    renderPlan({
      hostWorkspaces: [
        {
          hostId: 'gone',
          hostName: 'gone',
          workspacePath: '/srv/repo',
          planId: 1,
          command: 'agent',
          since: '2026-03-18T10:00:00.000Z',
          hostOffline: true,
          reportedAt: '2026-03-18T11:00:00.000Z',
        },
      ],
    });
    await expect.element(page.getByText('/srv/repo')).toBeVisible();
    await expect.element(page.getByText('Host is offline; report from')).toBeVisible();
  });
});

function shepherdPr(projectId: number, prNumber: number): ShepherdOpenPr {
  return {
    projectId,
    status: {
      pr_url: `https://github.com/example/repo/pull/${prNumber}`,
      pr_number: prNumber,
      owner: 'example',
      repo: 'repo',
      title: 'A PR',
      state: 'open',
      draft: 0,
      base_branch: 'main',
      head_branch: null,
      merge_queue_enqueued_at: null,
      auto_merge_enabled_at: null,
      auto_merge_method: null,
    },
    evaluation: {
      status: 'needs_attention',
      attention: [{ kind: 'ci_failed', label: 'CI failed', blocking: true }],
    },
    approved: false,
    linkedPlans: [],
    currentUserNeedsReviewRequest: false,
    canRequestDraftPreparation: false,
    shepherd: { source: 'auto', enrolledAt: '', botEnabled: false },
    draftPreparation: null,
  };
}

describe('a list row', () => {
  const fixCi = page.getByRole('button', { name: 'Fix CI' });
  beforeEach(() => twoHosts());

  test('uses the policy host and sends a chosen host', async () => {
    render(ShepherdPrRow, { pr: shepherdPr(7, 1) });
    await expect.element(hostSelect).toHaveValue('alpha');
    await hostSelect.selectOptions('server');
    await fixCi.click();
    expect(startPrCiFix).toHaveBeenCalledWith({ projectId: 7, prNumber: 1, hostId: 'server' });
  });

  test('shows why the policy host cannot be used', async () => {
    launchStateMock.options = {
      ...launchStateMock.options,
      preselected: { kind: 'host', hostId: 'gone' },
    };
    render(ShepherdPrRow, { pr: shepherdPr(7, 1) });
    await expect.element(page.getByText('Host gone cannot be used: Offline')).toBeVisible();
    await expect.element(fixCi).toBeDisabled();
  });

  test.each([
    ['PR', 7, 2],
    ['project', 8, 1],
  ] as const)('resets the choice when the %s changes', async (_name, projectId, prNumber) => {
    const { rerender } = render(ShepherdPrRow, { pr: shepherdPr(7, 1) });
    await hostSelect.selectOptions('server');
    await rerender({ pr: shepherdPr(projectId, prNumber) });
    await expect.element(hostSelect).toHaveValue('alpha');
    await fixCi.click();
    expect(startPrCiFix).toHaveBeenCalledWith({ projectId, prNumber });
  });
});
