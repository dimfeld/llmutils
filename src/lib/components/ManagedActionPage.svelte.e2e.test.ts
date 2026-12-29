// Managed machines in the action pages: provider selection, cost, and the status of a launch.

import { beforeEach, describe, expect, test, vi, type Mock } from 'vitest';
import { page } from 'vitest/browser';
import { render } from 'vitest-browser-svelte';
import { SvelteMap } from 'svelte/reactivity';
import { refreshAll } from '$app/navigation';

import {
  startAgent,
  startAutoreview,
  startGenerate,
  startShell,
} from '#lib/remote/plan_actions.remote.js';
import type { PlanDetail } from '#lib/server/db_queries.js';
import { launchStateMock, mockHost } from '#lib/test-utils/launch_state_mock.svelte.js';
import {
  cancelManagedLaunch,
  managedLaunchMock,
  mockLaunchView,
} from '#lib/test-utils/managed_launch_mock.svelte.js';
import type { ChatLaunchProvider } from '#lib/types/chat_launch.js';
import type { HostPolicy } from '$tim/projects/host_policy.js';
import { ActionHost } from '#lib/stores/action_host.svelte.js';
import PlanDetailComponent from './PlanDetail.svelte';
import ReadyToStartRow from './ReadyToStartRow.svelte';

vi.mock(
  '#lib/remote/launch_state.remote.js',
  () => import('#lib/test-utils/launch_state_mock.svelte.js')
);
vi.mock(
  '#lib/remote/managed_launches.remote.js',
  () => import('#lib/test-utils/managed_launch_mock.svelte.js')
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

const sprites = (overrides: Partial<ChatLaunchProvider> = {}): ChatLaunchProvider => ({
  provider: 'sprites',
  label: 'Sprites 2',
  projectAvailable: true,
  limits: { idleMinutes: 5, sleepRetentionHours: 24, maxActiveMachines: 3 },
  ...overrides,
});

function setup(
  policy: HostPolicy = { mode: 'any' },
  provider: ChatLaunchProvider = sprites()
): void {
  launchStateMock.options = {
    hosts: [mockHost('server', { name: 'Server', kind: 'server' }), mockHost('alpha')],
    policy,
    providers: [provider],
    preselected:
      'provider' in policy
        ? { kind: 'provider', provider: 'sprites' }
        : { kind: 'host', hostId: 'server' },
    project: null,
  };
}

const hostSelect = page.getByRole('combobox', { name: 'Host' });
const generate = page.getByRole('button', { name: 'Generate', exact: true });
const shell = page.getByRole('button', { name: 'Shell', exact: true });
const cancel = page.getByRole('button', { name: 'Cancel launch' });
const cost = page.getByText(/A launch can create a machine that Sprites 2 bills/);

const emit = (eventName: string): void => {
  for (const callback of sessionCallbacks) callback(eventName);
};

function renderPlan(): void {
  render(PlanDetailComponent, {
    props: {
      plan: makePlanDetail({ status: 'pending', displayStatus: 'pending' }) as PlanDetail,
      projectId: '123',
    },
  });
}

beforeEach(() => {
  vi.clearAllMocks();
  launchStateMock.reset();
  managedLaunchMock.reset();
  sessionManager.sessions.clear();
  sessionCallbacks.clear();
  for (const start of [startGenerate, startAgent, startShell, startAutoreview]) {
    (start as unknown as Mock)
      .mockReset()
      .mockResolvedValue({ status: 'queued', requestId: 'r1', hostId: null });
  }
});

describe('the selection of a managed machine provider', () => {
  test('under any host the server is preselected, and the user can choose the provider', async () => {
    setup();
    renderPlan();
    await expect.element(hostSelect).toHaveValue('server');
    await expect.element(cost).not.toBeInTheDocument();
    await expect.element(shell).toBeEnabled();

    await hostSelect.selectOptions('provider:sprites');
    await expect.element(cost).toBeVisible();
    await expect.element(page.getByText(/sleeps for up to 24 hours/)).toBeVisible();
    await expect.element(shell).toBeDisabled();
    await expect
      .element(page.getByText(/only Generate, Run Agent, Review, and Generate Proof can start/))
      .toBeVisible();

    await generate.click();
    expect(startGenerate).toHaveBeenCalledWith({ planUuid: 'plan-1', provider: 'sprites' });
  });

  test('a required provider locks the choice, and the server applies it', async () => {
    setup({ mode: 'required', provider: 'sprites' });
    renderPlan();
    await expect.element(hostSelect).toHaveValue('provider:sprites');
    await expect.element(hostSelect).toBeDisabled();
    await expect.element(cost).toBeVisible();
    await generate.click();
    expect(startGenerate).toHaveBeenCalledWith({ planUuid: 'plan-1' });
  });

  test('a default provider sends the explicit server', async () => {
    setup({ mode: 'default', provider: 'sprites' });
    renderPlan();
    await expect.element(hostSelect).toHaveValue('provider:sprites');
    await expect.element(shell).toBeDisabled();
    await hostSelect.selectOptions('server');
    await expect.element(cost).not.toBeInTheDocument();
    await shell.click();
    expect(startShell).toHaveBeenCalledWith({ planUuid: 'plan-1', hostId: 'server' });
  });

  test('an unavailable provider shows its reason and starts nothing', async () => {
    setup(
      { mode: 'default', provider: 'sprites' },
      sprites({ projectAvailable: false, unavailableReason: 'The project has no remote' })
    );
    renderPlan();
    await expect.element(hostSelect).toHaveValue('provider:sprites');
    await expect
      .element(page.getByText('Sprites 2 cannot be used: The project has no remote'))
      .toBeVisible();
    await expect.element(generate).toBeDisabled();
  });
});

describe('the status of a managed launch in the action page', () => {
  test('goes from queued to a started session, without a timeout', async () => {
    setup({ mode: 'default', provider: 'sprites' });
    managedLaunchMock.views.set('r1', mockLaunchView({ position: 2 }));
    renderPlan();
    await generate.click();
    await expect.element(page.getByText(/Position 2 in the queue/)).toBeVisible();
    await expect.element(cancel).toBeVisible();

    managedLaunchMock.views.set(
      'r1',
      mockLaunchView({
        state: 'running',
        position: null,
        canCancel: false,
        lastStep: 'session_started',
      })
    );
    addSession('c1', 'r1');
    await expect.element(page.getByText('Last step: Session started')).toBeVisible();
    await expect
      .element(page.getByRole('link', { name: 'View session' }))
      .toHaveAttribute('href', '/projects/123/sessions/c1');
    await expect.element(cancel).not.toBeInTheDocument();

    // A sleeping or disconnected host keeps the session.
    sessionManager.sessions.set('c1', {
      connectionId: 'c1',
      status: 'offline',
      sessionInfo: { command: 'agent', launchRequestId: 'r1' },
    });
    emit('session:disconnect');
    await expect.element(page.getByRole('link', { name: 'View session' })).toBeVisible();
  });

  test('cancels a queued launch and shows a failure', async () => {
    setup({ mode: 'default', provider: 'sprites' });
    managedLaunchMock.views.set('r1', mockLaunchView());
    renderPlan();
    await generate.click();
    await cancel.click();
    expect(cancelManagedLaunch).toHaveBeenCalledWith({ requestId: 'r1' });

    managedLaunchMock.views.set(
      'r1',
      mockLaunchView({
        state: 'failed',
        position: null,
        canCancel: false,
        error: 'The setup script failed',
        lastStep: 'runner_connected',
      })
    );
    await expect.element(page.getByText('The setup script failed')).toBeVisible();
    await expect.element(page.getByText('Last step: Runner connected')).toBeVisible();
    await expect.element(generate).toBeEnabled();
  });

  test('shows a waiting launch again after a page load', async () => {
    setup({ mode: 'default', provider: 'sprites' });
    managedLaunchMock.views.set('r7', mockLaunchView({ requestId: 'r7' }));
    launchStateMock.conflicts.set('plan-1', {
      state: 'managed_waiting',
      hostId: null,
      hostName: null,
      command: 'agent',
      requestId: 'r7',
      managed: true,
      message: 'A launch waits for a managed machine.',
    });
    renderPlan();
    await expect.element(page.getByText(/Position 1 in the queue/)).toBeVisible();
    await expect.element(cancel).toBeVisible();
  });
});

describe('the host argument of an action that managed machines do not support', () => {
  const target = () => ({ projectId: 123 });

  test('throws for a provider of the policy and for an explicit provider', () => {
    setup({ mode: 'default', provider: 'sprites' });
    const policy = new ActionHost(target, 'Chat');
    expect(() => policy.request).toThrow('Managed machines cannot run this action.');
    policy.choose('server');
    expect(policy.request).toEqual({ hostId: 'server' });

    setup();
    const explicit = new ActionHost(target, 'Chat');
    expect(explicit.request).toEqual({});
    explicit.choose('provider:sprites');
    expect(() => explicit.request).toThrow('Managed machines cannot run this action.');
  });

  test('uses the required policy target when a saved page choice is stale', () => {
    setup({ mode: 'required', hostId: 'server' });
    launchStateMock.options = {
      ...launchStateMock.options,
      hosts: [
        launchStateMock.options.hosts[0]!,
        mockHost('alpha', {
          projectAvailable: false,
          projectUnavailableReason: 'Project requires host Server',
        }),
        mockHost('other'),
      ],
      preselected: { kind: 'host', hostId: 'alpha' },
    };
    const actionHost = new ActionHost(() => ({ projectId: 123, planUuid: 'plan-1' }));
    actionHost.choose('other');

    expect(actionHost.selectedHostId).toBe('alpha');
    expect(actionHost.requiredHostName).toBe('Server');
    expect(actionHost.problem).toBe('Host alpha cannot be used: Project requires host Server');
    expect(actionHost.request).toEqual({});
  });
});

describe('a list row with a managed launch', () => {
  test('can start again after the launch was cancelled', async () => {
    setup({ mode: 'default', provider: 'sprites' });
    managedLaunchMock.views.set('r1', mockLaunchView());
    render(ReadyToStartRow, {
      props: {
        plan: { ...makePlanDetail(), taskCounts: { done: 0, total: 0 } } as never,
        projectId: '123',
      },
    });
    const runAgent = page.getByRole('button', { name: 'Run Agent' });
    await runAgent.click();
    await expect.element(cancel).toBeVisible();
    await expect.element(runAgent).not.toBeInTheDocument();

    await cancel.click();
    managedLaunchMock.views.set(
      'r1',
      mockLaunchView({ state: 'cancelled', position: null, canCancel: false })
    );
    await expect.element(runAgent).toBeEnabled();

    (startAgent as unknown as Mock).mockResolvedValue({ status: 'queued', requestId: 'r2' });
    managedLaunchMock.views.set('r2', mockLaunchView({ requestId: 'r2', position: 4 }));
    await runAgent.click();
    expect(startAgent).toHaveBeenCalledTimes(2);
    await expect.element(page.getByText(/Position 4 in the queue/)).toBeVisible();
  });
});
